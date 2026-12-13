// Dotz mode extension; behaviour depends on which session loads it:
// - gateway orchestrator (DOTZ_ORCHESTRATOR=1): dotz_send / dotz_lane / dotz_schedule / dotz_auth tools, recall after compaction.
// - lane session (DOTZ_LANE set): dotz_auth and dotz_main (a request to the main session) tools; 5-minute prompt cache (1h is for the orchestrator only; idle warming covers waits).
// - an OmO task worker of a lane or the orchestrator (DOTZ_LANE or DOTZ_ORCHESTRATOR=1, + OMO_SENPI_TASK_DEPTH): owner rules,
//   output caps, 5-minute cache, the token cap and the in-place compaction past a context threshold (task-cap.ts).
// - any other session: "<name>모드 켜" (dotz_mode tool, /dotz on) makes this terminal a thin client of the
//   gateway: typed input is forwarded to the gateway orchestrator instead of the local model, replies addressed to
//   the terminal are shown here. "<name>모드 꺼" or /dotz off stops forwarding. No terminal needs to stay open.
// - orchestrator, lanes and their workers: the thinking of finished turns kept across a compaction is left out of
//   later requests (compact-kept.ts).
// - orchestrator, lanes and their workers also get the deferred dotz_recall tool (recall-tool.ts), a search of the owner's past conversations.
// - every session above also gets the worker guard (guard.ts) and the /doctor, /handover, /token-audit commands (harness-tools.ts);
//   config key `guard`, see docs/reference.md. Each skips itself when the owner's original ~/.omp extension of that name is installed.

import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, relative } from "node:path";
import { FIELD_TYPES } from "../hub/authfields.ts";
import { openRequestsBlock } from "../hub/recall-parts.ts";
import { laneContract, recallContract } from "../hub/recall-contract.ts";
import { blockedByFeatures } from "../hub/featuredirs.ts";
import { runWithReceipt, summarize } from "../hub/receipts.ts";
import { mergeGate, recordReview, Refusal, type Scope } from "../hub/mergegate.ts";
import { MAIL_TURN_MARK, mailTurnDeny, prepareCommitIdentity, publicPostDeny, systemDeny } from "../hub/systemdeny.ts";
import { lockedCodeDir } from "../hub/selfupdate-local.ts";
import { loadPlugins, pluginDeny } from "../hub/plugins.ts";
import { createRefusals } from "./refusals.ts";
import { installMailTurn } from "./mail-turn.ts";
import { connectText, type ConnectView } from "./connect-view.ts";
import { staysInTerminal } from "./terminal-input.ts";
import { installCompactKept } from "./compact-kept.ts";
import { defaultDataDir, dryRun, hubPid, liveDataDir, liveWrite, throwawayReason } from "../hub/live-guard.ts";
import { codeLockReason, externalAction, installGuard, installSubagentGuard, sharedWriteBlock } from "./guard.ts";
import { channelCommand } from "./guard-channels.ts";
import { dataDir, loadGuardConfig } from "./guard-config.ts";
import { pipedStatusBlock } from "./guard-pipe.ts";
import { expandShellVars } from "./guard-shell.ts";
import { replySendDeny } from "./guard-send.ts";
import { installHarnessTools } from "./harness-tools.ts";
import { installOutputCap } from "./output-cap.ts";
import { installOwnerValues } from "./owner-values.ts";
import { installTaskCap } from "./task-cap.ts";
import { installEffortBound } from "./effort-bound.ts";
import { installBgGuard } from "./bg-guard.ts";
import { shortCache } from "./short-cache.ts";
import { installSubagentBrief } from "./subagent-brief.ts";
import { jsonZod, params } from "./schema.ts";
import { secretIn } from "./peer-secrets.ts";
import { recallTool } from "./recall-tool.ts";
import { scheduleAddRefusal } from "./schedule-tool.ts";
import { type Host, ompHosts, refuseInSubagents } from "./omp-host.ts";
import { installCrossWorkerSession, workerTool } from "./worker-tool.ts";

// The claude.ai connectors (Gmail/Calendar/Drive/Docs) arrive after turn 1, adding 48 tools mid-conversation and busting the prompt cache; keep off unless owner overrides.
const keepClaudeAiConnectorsOff = (): void => void (process.env.ENABLE_CLAUDEAI_MCP_SERVERS ??= "false");

const DATA = process.env.DOTZ_DIR ?? join(homedir(), ".dotz");
const PKG = join(import.meta.dir, "..");
const NAME = (() => {
	try {
		return String(JSON.parse(readFileSync(join(DATA, "config.json"), "utf8")).identity?.name ?? "").trim() || "dotz";
	} catch {
		return "dotz";
	}
})();
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s*");
const OFF = new RegExp(`^\\s*((${escape(NAME)}|dotz)\\s*모드\\s*(꺼|끄기|종료|off)|\\/dotz\\s+off)\\s*$`, "i");

// The owner's blocked-command rules live in guard-config.ts, so the hub's model guard reads the same rules (hub/model-guard.ts ownerOnlyModel).
export { blockedBy } from "./guard-config.ts";

// The text a deny line is matched against: omp's `bash` command, or the code of OmO's `eval` cell (OmO has no bash
// tool; shell commands run inside eval as Bun.$ / subprocess / tool.bash, so the whole cell is checked).
export function shellText(event: any): string | undefined {
	const tool = String(event?.toolName ?? "");
	if (tool === "bash") return String(event?.input?.command ?? "");
	if (tool === "eval") return String(event?.input?.code ?? "");
	return channelCommand(tool, event?.input);
}

// A test, probe or hand-started copy (hub/live-guard.ts): read once per call, since hub.pid changes with the gateway.
const throwaway = () => throwawayReason({ hubPid: hubPid(DATA) });

function enforceRules(pi: any): void {
	let ready = false;
	const refusals = createRefusals();
	installMailTurn(pi, MAIL_TURN_MARK, mailTurnDeny);
	// Plugin load and reload lines (a failed reload keeps the old guard) go to hub.log, where the owner reads the gateway's.
	const pluginLog = (line: string) => {
		try {
			appendFileSync(join(DATA, "hub.log"), `${new Date().toISOString()} agent ${process.pid}: ${line}\n`);
		} catch (error) {
			console.error(`dotz: ${line} (hub.log not written: ${error})`);
		}
	};
	const loading = loadPlugins(DATA, pluginLog).then(() => void (ready = true));
	const check = (event: any) => {
		const copy = throwaway();
		const live = copy ? liveWrite(event, [...new Set([liveDataDir(DATA), defaultDataDir()].filter((d): d is string => Boolean(d)))]) : undefined;
		if (live) return { block: true, reason: `Blocked by dotz: this session is a throwaway (${copy}) and may not change the owner's live state: ${live}. Set DOTZ_ALLOW_LIVE=1 for a deliberate live run.` };
		// Orchestrator, lanes and their workers never change the code of an install that is not a developer checkout.
		if (process.env.DOTZ_ORCHESTRATOR === "1" || process.env.DOTZ_LANE || process.env.DOTZ_CROSS_WORKER) {
			const locked = lockedCodeDir(DATA);
			const refused = locked && codeLockReason(String(event?.toolName ?? ""), event?.input, process.cwd(), locked);
			if (refused) return { block: true, reason: refused };
		}
		const command = shellText(event);
		if (command === undefined) return;
		const system = systemDeny(command);
		if (system) return { block: true, reason: `Blocked by dotz: ${system}.` };
		const send = replySendDeny(String(event?.toolName ?? ""), event?.input);
		if (send) return { block: true, reason: refusals.say(send) };
		const post = publicPostDeny(command, DATA, process.cwd());
		if (post) return { block: true, reason: refusals.say(`Blocked by dotz: ${post}.`) };
		const plugin = pluginDeny(command, DATA);
		if (plugin) return { block: true, reason: refusals.say(plugin) };
		const file = join(DATA, "RULES.md");
		const reason = existsSync(file) ? blockedBy(command, readFileSync(file, "utf8")) : undefined;
		if (reason) return { block: true, reason: refusals.say(`Blocked by the owner's rule (${file}): ${reason}. Do not work around it; report it if the task needs it.`) };
		const feature = blockedByFeatures(DATA, command);
		if (feature) return { block: true, reason: refusals.say(`Blocked by the owner's feature (${join(DATA, "features", feature.id, "feature.md")}): ${feature.reason}. Do not work around it; report it if the task needs it.`) };
		const prepared = prepareCommitIdentity(command, DATA, process.cwd());
		if (prepared) return { block: true, reason: refusals.say(`Blocked by dotz: ${prepared}`) };
	};
	pi.on("tool_call", (event: any) => (ready ? check(event) : loading.then(() => check(event))));
	pi.on("input", () => void refusals.reset());
	pi.on("agent_end", () => void refusals.reset());
}

// The owner-protecting part of the worker guard (guard.ts) for an OmO task worker, which never loads installGuard: guard.ts gates its
// external-command block on omp's `bash` tool and a "sub" agent, and an OmO worker is the main agent of its own process and runs its
// shell inside `eval`. enforceRules already covers systemdeny, public posts and pushes (privacy, identity) and the code lock; this adds
// the external-impact commands (push, PR, publish, deploy, ssh: the lane or orchestrator runs them), the piped push/test status, and the
// shared-file write of a lane's or conversation's worker. Brief, budget and model gates stay with the session that spawns workers.
function workerGuard(pi: any): void {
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

let hubCache: { dir: string; url: string; token: string } | undefined;
function hub(refresh = false): { url: string; token: string } | undefined {
	if (!refresh && hubCache && hubCache.dir === DATA) return hubCache;
	try {
		const cfg = JSON.parse(readFileSync(join(DATA, "config.json"), "utf8"));
		return (hubCache = { dir: DATA, url: `http://127.0.0.1:${process.env.DOTZ_PORT ?? cfg.web?.port ?? 7420}`, token: readFileSync(join(DATA, "secrets", "hub-token"), "utf8").trim() });
	} catch {
		return (hubCache = undefined);
	}
}
export const HUB_CALL_TIMEOUT_MS = 30_000;
export const callSignal = (signal?: AbortSignal, timeoutMs = HUB_CALL_TIMEOUT_MS): AbortSignal => (signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs));
async function call(path: string, init: RequestInit & { timeoutMs?: number } = {}): Promise<any> {
	let h = hub();
	if (!h) throw new Error("dotz is not set up yet: run `bun <plugin>/setup.ts`");
	const copy = (init.method ?? "GET") !== "GET" ? throwaway() : undefined;
	if (copy) return dryRun(path, init as { method?: string; body?: unknown }, copy);
	const { timeoutMs = HUB_CALL_TIMEOUT_MS, signal, ...rest } = init;
	const send = (c: { url: string; token: string }) => fetch(c.url + path, { ...rest, signal: callSignal(signal ?? undefined, timeoutMs), headers: { "x-dotz-token": c.token, "Content-Type": "application/json", ...(rest.headers ?? {}) } });
	let r = await send(h).catch(e => { h = hub(true); if (!h) throw e; return send(h); });
	if ((r.status === 401 || r.status === 403) && (h = hub(true))) r = await send(h);
	const text = await r.text();
	const data = text ? JSON.parse(text) : {};
	if (!r.ok) throw Object.assign(new Error(data.error ?? data.reason ?? `${r.status}`), { status: r.status });
	return data;
}

type AuthParams = { site: string; kind: "secret" | "otp" | "approve" | "form"; fields?: string[]; form?: { type: string; label?: string; optional?: boolean; mask?: boolean }[]; remember?: boolean; purpose: string; target?: string; timeout_minutes?: number; from_mail?: string; mail_account?: string; mail_minutes?: number };

// Web-login credentials typed by the owner in the web app only (Discord carries a link button, never a value). The value goes only to the gateway: the
// secret kind lands in a 0600 file, the otp kind is fetched once with `take`; this tool never sees or returns a value.
function authTool(pi: any, lane?: string): void {
	const z = pi.zod;
	const where = lane ? `Posted to lane Discord channel + web app.` : `target: chat (default)|alert|lane:<name>|ch:<id>|th:<id>.`;
	pi.registerTool({
		name: "dotz_auth",
		label: "Dotz auth",
		description: `Ask owner in web app for logins/personal/security data (password/OTP/card/address/phone/ID/DOB). NEVER ask/accept in chat; if pasted, ignore and use tool. Values stay out of prompt/logs/chat. Trigger 2FA once; never retry. kind=secret {fields?: username|password|code (default username,password)} -> 0600 JSON path; kind=form {form:[{type (${FIELD_TYPES.join("|")}), label?, optional?, mask?}], remember?} -> JSON path+keys (remember=true: secrets/<site>; false: one-time secrets/once, delete after use); kind=otp {from_mail?, mail_account?, mail_minutes? 1-60} -> tries mail then owner, returns one-time take cmd; kind=approve -> owner confirms push/FIDO. site=[a-z0-9._-], purpose=1 line, ${where} timeout_minutes 1-30 (default 10).`,
		parameters: z.object({
			site: z.string(),
			kind: z.enum(["secret", "otp", "approve", "form"]),
			fields: z.array(z.enum(["username", "password", "code"])).optional(),
			form: z.array(z.object({ type: z.enum(FIELD_TYPES), label: z.string().optional(), optional: z.boolean().optional(), mask: z.boolean().optional() })).optional(),
			remember: z.boolean().optional(),
			purpose: z.string(),
			...(lane ? {} : { target: z.string().optional() }),
			timeout_minutes: z.number().min(1).max(30).optional(),
			from_mail: z.string().optional(),
			mail_account: z.string().optional(),
			mail_minutes: z.number().min(1).max(60).optional(),
		}),
		async execute(_id: string, p: AuthParams, signal?: AbortSignal) {
			const text = (t: string) => ({ content: [{ type: "text", text: t }] });
			const takeText = (what: string, takePath: string) => text(`The ${what} OTP code is ready. Take it once, within 5 minutes, and pipe it straight into the consumer without printing it: curl -s -H "x-dotz-token: $(cat ${join(DATA, "secrets", "hub-token")})" ${hub()?.url ?? ""}${takePath}`);
			let purpose = p.purpose;
			if (p.kind === "otp" && p.from_mail) {
				const miss = await call("/api/auth/mail-code", { method: "POST", body: JSON.stringify({ site: p.site, from: p.from_mail, account: p.mail_account, minutes: p.mail_minutes }), signal }).then(
					(m: { ok?: boolean; id?: string; take?: string; reason?: string; detail?: string }) => (m.ok && m.id ? { take: m.take ?? `/api/auth/${m.id}/take` } : { why: m.detail ?? m.reason ?? "no result" }),
					(e: unknown) => ({ why: e instanceof Error ? e.message : "unavailable" }),
				);
				if ("take" in miss) return takeText(`${p.site} (from mail)`, miss.take);
				purpose = `${purpose} (메일에서 못 찾음: ${miss.why})`;
			}
			const body: Record<string, unknown> = { site: p.site, kind: p.kind, purpose, target: lane ? `lane:${lane}` : (p.target ?? "chat"), ...(lane ? {} : { session: process.env.DOTZ_CONV ?? "main" }) };
			if (p.fields) body.fields = p.fields;
			if (p.form) body.form = p.form;
			if (p.remember !== undefined) body.remember = p.remember;
			if (p.timeout_minutes) body.timeout_minutes = p.timeout_minutes;
			const { id }: { id: string } = await call("/api/auth", { method: "POST", body: JSON.stringify(body), signal });
			const cancel = async () => {
				await call(`/api/auth/${id}`, { method: "DELETE" }).catch(() => undefined);
				return text(`Auth request for ${p.site} cancelled (this call was aborted).`);
			};
			for (;;) {
				if (signal?.aborted) return cancel();
				let r: { status: string; path?: string; take?: string; keys?: string[]; once?: boolean; error?: string };
				try {
					r = await call(`/api/auth/${id}?wait=50`, { signal, timeoutMs: 65_000 });
				} catch (e: unknown) {
					if (signal?.aborted) return cancel();
					if (e instanceof Error && "status" in e && e.status === 404) return text(`Auth request for ${p.site} was lost (the gateway restarted). Ask again if it is still needed.`);
					throw e;
				}
				if (r.status === "pending") continue;
				if (r.status === "entered" && p.kind === "form") {
					return text(`The owner filled in the ${p.site} form. Stored encrypted at ${r.path}, a JSON object {${(r.keys ?? []).join(", ")}}${r.once ? "; one-time: the gateway removes it within an hour, you delete it right after use" : "; kept for reuse"}. Read it at run time with \`bun ${join(PKG, "hub", "secrets-cli.ts")} get ${relative(join(DATA, "secrets"), r.path ?? "")} [field]\` piped straight into what needs it; never put the values in prompts, briefs, reports, logs or chat.`);
				}
				if (r.status === "entered" && p.kind !== "otp") {
					const fields = (p.fields ?? (p.kind === "secret" ? ["username", "password"] : [])).join(", ");
					return text(`The owner entered the ${p.site} credentials. Stored encrypted at ${r.path}, a JSON object {${fields}}. Read it at run time with \`bun ${join(PKG, "hub", "secrets-cli.ts")} get ${relative(join(DATA, "secrets"), r.path ?? "")} [field]\` piped straight into what needs it; never put the values in prompts, briefs, reports or logs.`);
				}
				if (r.status === "entered") {
					const h = hub();
					return text(`The owner entered the ${p.site} OTP code. Take it once, within 5 minutes, and pipe it straight into the consumer without printing it: curl -s -H "x-dotz-token: $(cat ${join(DATA, "secrets", "hub-token")})" ${h?.url ?? ""}${r.take ?? `/api/auth/${id}/take`}`);
				}
				if (r.status === "failed") return text(`The owner answered the ${p.site} request, but the gateway could not store it (${r.error ?? "store failed"}). Nothing was saved; tell the owner, and ask again once that is fixed.`);
				return text(`Auth request for ${p.site}: ${r.status}.`);
			}
		},
	});
}

async function ensureGateway(): Promise<void> {
	try {
		await call("/api/health");
		return;
	} catch {
		spawn("bun", [join(PKG, "hub", "main.ts")], { detached: true, stdio: "ignore", env: process.env }).unref();
	}
	for (let i = 0; i < 60; i++) {
		await Bun.sleep(250);
		if (await call("/api/health").then(() => true, () => false)) return;
	}
	throw new Error("gateway did not start (see ~/.dotz/hub.log)");
}

// The owner's open requests, which the gateway keeps in a file beside the session's pending.json (hub/open-ledger.ts): the summary does not carry them.
function ledger(): string {
	let tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
	try {
		tz = JSON.parse(readFileSync(join(DATA, "config.json"), "utf8")).identity?.timezone || tz;
	} catch {
		// no readable config: the machine's zone stands in
	}
	const block = openRequestsBlock(process.env.DOTZ_LEDGER_FILE ?? join(DATA, "pending-ledger.json"), tz);
	return block ? `\n\n${block}` : "";
}

// DOTZ_MODE_IN_SYSTEM: the hub put identity and MODE in this process's system prompt (hub/orchestrator.ts, caps.modeInSystem), which a compaction keeps.
export const recall = (): string => recallContract(DATA, PKG, { modeInSystem: process.env.DOTZ_MODE_IN_SYSTEM === "1", light: process.env.DOTZ_LIGHT === "1", conv: process.env.DOTZ_CONV }).text;

// Re-running a Done-when command on an unchanged checkout is wasted time: a stored pass for the same command, HEAD,
// uncommitted state and env is returned instead of running it again. A failure always re-runs.
function verifyTool(pi: any): void {
	const z = pi.zod;
	pi.registerTool({
		name: "dotz_verify",
		label: "Dotz verify",
		description: "Run a git-checkout check with a 6h pass receipt (reused on identical HEAD/diff/env; failures re-run). Use for tests/build/lint, never live external state. {command (bash -lc, 15m cap), cwd, env?}.",
		parameters: z.object({ command: z.string(), cwd: z.string(), env: z.array(z.string()).optional() }),
		async execute(_id: string, p: { command: string; cwd: string; env?: string[] }, signal?: AbortSignal) {
			const r = await runWithReceipt({ ...p, signal });
			return { content: [{ type: "text", text: summarize(r) }] };
		},
	});
}

// Connecting a messenger from the conversation: the same flow as the web settings (hub/onboarding.ts); the hub messages `target` when the owner has a step.
function connectTool(pi: any): void {
	const z = pi.zod;
	pi.registerTool({
		name: "dotz_connect",
		label: "Dotz connect",
		description: "Connect a messenger the owner uses (discord, jandi, slack, telegram). start {messenger, target: the chat that asked}: begins the guided connection; the hub tells the owner each step in that chat. continue {choice?}: after the owner did the step or picked one of the listed choices. status / cancel. Returns the state, the step, what the owner does and any numbered choices; never a token.",
		parameters: z.object({ messenger: z.enum(["discord", "jandi", "slack", "telegram"]), action: z.enum(["start", "continue", "status", "cancel"]), target: z.string(), choice: z.string().optional() }),
		async execute(_id: string, p: { messenger: string; action: string; target: string; choice?: string }) {
			const base = `/api/onboarding/${p.messenger}`;
			const post = (path: string, body?: unknown) => call(`${base}/${path}`, { method: "POST", ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
			const view: ConnectView = p.action === "start" ? await post("start", { notify: p.target }) : p.action === "continue" ? await post("continue", p.choice ? { choice: p.choice } : undefined) : p.action === "cancel" ? await post("cancel") : await call(base);
			return { content: [{ type: "text", text: connectText(view) }] };
		},
	});
}

// Landing reviewed work (hub/mergegate.ts): the verdict is pinned to the commit it read, the merge to that commit and green CI.
function mergeTool(pi: any): void {
	const z = pi.zod;
	pi.registerTool({
		name: "dotz_merge",
		label: "Dotz merge",
		description: "Land reviewed work. action=review {cwd, verdict CLEAR|BLOCK, pr?, sha?, scope? (required with pr: universal|personal; personal refused -> custom layer)}: record review for head. action=merge {cwd, pr?, into?}: with pr, squash-merge via gh if head is CLEAR-reviewed and CI green; without pr, fast-forward into `into` if CLEAR-reviewed.",
		parameters: z.object({ action: z.enum(["review", "merge"]), cwd: z.string(), verdict: z.enum(["CLEAR", "BLOCK"]).optional(), pr: z.string().optional(), sha: z.string().optional(), scope: z.enum(["universal", "personal"]).optional(), into: z.string().optional() }),
		async execute(_id: string, p: { action: "review" | "merge"; cwd: string; verdict?: "CLEAR" | "BLOCK"; pr?: string; sha?: string; scope?: Scope; into?: string }) {
			try {
				if (p.action === "review" && !p.verdict) throw new Refusal("action=review needs verdict");
				const text = p.action === "review" ? await recordReview({ cwd: p.cwd, verdict: p.verdict!, pr: p.pr, sha: p.sha, scope: p.scope }) : await mergeGate({ cwd: p.cwd, pr: p.pr, into: p.into });
				return { content: [{ type: "text", text }] };
			} catch (e) {
				if (e instanceof Refusal) return { content: [{ type: "text", text: `MERGE_REFUSED ${e.message}` }] };
				throw e;
			}
		},
	});
}

// A conversation's own session (DOTZ_CONV, hub/convsessions.ts) is reminded of its scope after a compaction, as at its start.
const convScope = (): string => process.env.DOTZ_CONV_SCOPE || `You are ${NAME}'s session for the conversation ${process.env.DOTZ_CONV_NAME || process.env.DOTZ_CONV} (${process.env.DOTZ_CONV}). You answer only here; the main session oversees every conversation; to hand work elsewhere use dotz_conv send main.`;

const registerCompact = (pi: any, lane: boolean): void => {
	// Re-read static dotz-mode before guard's volatile orchestrator-state so prompt cache prefix stays ordered across compactions.
	pi.on("session_compact", (_e: any, ctx: any) => {
		if (isMain(ctx)) pi.sendMessage({ customType: "dotz-mode", content: lane ? laneContract(process.env.DOTZ_LANE_CONTRACT) : recall() + ledger() + (process.env.DOTZ_CONV ? `\n\n${convScope()}` : ""), display: false }, { deliverAs: "nextTurn" });
	});
};

function orchestratorTools(pi: any, withCompact = true): void {
	const z = pi.zod, conv = process.env.DOTZ_CONV, slimConv = !process.env.DOTZ_LANE && (conv === "quick" || Boolean(conv?.startsWith("mail:")));
	if (!slimConv) { verifyTool(pi); mergeTool(pi); authTool(pi); escalateTool(pi); }
	connectTool(pi); recallTool(pi, DATA); if (withCompact) registerCompact(pi, false);
	pi.registerTool({
		name: "dotz_send",
		label: "Dotz send",
		description: `Send as ${NAME} to another target or edit a mid-turn progress note (update_key). Final answer already goes to the asking channel. target: chat|dm|worklog|alert|lane:<name>|ch:<id>|th:<id>|web|terminal. reply_to=Discord msg id. \`[file] /abs/path\` attaches a file. resolves=words from an earlier [ask] (or "*") to clear it on [done]. Never include secrets.`,
		parameters: z.object({ target: z.string(), text: z.string(), reply_to: z.string().optional(), update_key: z.string().optional(), resolves: z.string().optional() }),
		async execute(_id: string, p: any) {
			// The hub refuses a conversation session's post into another conversation (hub/routes.ts /api/send).
			const r = await call("/api/send", { method: "POST", body: JSON.stringify({ ...p, session: process.env.DOTZ_CONV ?? "main" }) });
			return { content: [{ type: "text", text: r.delivered ? `sent to ${p.target}` : `not delivered: ${r.reason}` }] };
		},
	});
	pi.registerTool({
		name: "dotz_conv",
		label: "Dotz conversations",
		description: `Manage ${NAME}'s isolated conversation sessions (mail, project channels, settings, alerts). action=list; read {key, limit?}; send {key, text, back?, quiet?} (quiet notifies owner only on [ask]/[fail]). Scoped sessions may send only to main; never loop.`,
		parameters: z.object({ action: z.enum(["list", "read", "send"]), key: z.string().optional(), text: z.string().optional(), limit: z.number().min(1).max(40).optional(), back: z.boolean().optional(), quiet: z.boolean().optional() }),
		async execute(_id: string, p: any) {
			const from = process.env.DOTZ_CONV ?? "main";
			if (p.action === "list") {
				const r = await call("/api/conv-sessions");
				return { content: [{ type: "text", text: JSON.stringify(r).slice(0, 4000) }] };
			}
			if (!p.key) return { content: [{ type: "text", text: "key required (from list)" }] };
			const out = p.action === "read"
				? await call(`/api/conv-sessions/${encodeURIComponent(p.key)}/history?limit=${p.limit ?? 20}`).catch(e => ({ error: e.message }))
				: await call(`/api/conv-sessions/${encodeURIComponent(p.key)}/send`, { method: "POST", body: JSON.stringify({ text: p.text, from, back: p.back, quiet: p.quiet }) }).catch(e => ({ error: e.message }));
			return { content: [{ type: "text", text: JSON.stringify(out).slice(0, 4000) }] };
		},
	});
	pi.registerTool({
		name: "dotz_channel",
		label: "Dotz work channel",
		description: "Discord work channels. setup {channel (ch:<id>), purpose, logins?, monitors?, standing?, basis?, scope?, hours?} (replaces): logins [{session_url, expect?, login_url?, secret?, host?, profile?}] 0-LLM keepalive/relogin (2FA/missing pw -> owner); monitors [{command, every_minutes, on: change|match|fail, pattern?, label?}]; standing auto-actions need verbatim owner `basis` + `scope` (once|task <=24h|hours <=720; no permanent grant; same standing+basis reuses grant; never covers mail or personal data). list; clear {channel}; create {name}; thread {channel (chat|ch:<id>), name, text (1st para -> channel, rest -> thread)} -> th:<id>; thread_status {channel: th:<id>, status: working|waiting|done}; delete {channel, archive? (def true)} (owner request only; keeps monitors/logins; refused if session runs).",
		parameters: z.object({ action: z.enum(["setup", "list", "clear", "create", "delete", "thread", "thread_status"]), archive: z.boolean().optional(), status: z.enum(["working", "waiting", "done"]).optional(), channel: z.string().optional(), name: z.string().optional(), kind: z.string().optional(), text: z.string().optional(), purpose: z.string().optional(), standing: z.string().optional(), basis: z.string().optional(), scope: z.enum(["once", "task", "hours"]).optional(), hours: z.number().optional(), logins: z.array(z.object({ session_url: z.string(), expect: z.string().optional(), login_url: z.string().optional(), secret: z.string().optional(), host: z.string().optional(), profile: z.string().optional() })).optional(), monitors: z.array(z.object({ command: z.string(), every_minutes: z.number().optional(), on: z.enum(["change", "match", "fail"]).optional(), pattern: z.string().optional(), label: z.string().optional() })).optional() }),
		async execute(_id: string, p: any) {
			const out =
				p.action === "setup" ? await call("/api/channels/setup", { method: "POST", body: JSON.stringify(p) })
				: p.action === "create" ? await call("/api/channels/create", { method: "POST", body: JSON.stringify({ name: p.name }) })
				: p.action === "thread" ? await call("/api/channels/thread", { method: "POST", body: JSON.stringify({ channel: p.channel, name: p.name, kind: p.kind, text: p.text }) })
				: p.action === "thread_status" ? await call("/api/channels/thread_status", { method: "POST", body: JSON.stringify({ thread: p.channel, status: p.status }) })
				: p.action === "delete" ? await call(`/api/projects/${encodeURIComponent(`ch:${String(p.channel ?? "").replace(/^ch:/, "")}`)}`, { method: "DELETE", body: JSON.stringify({ archive: p.archive }) })
				: p.action === "list" ? await call("/api/channels")
				: await call(`/api/channels/${String(p.channel ?? "").replace(/^ch:/, "")}`, { method: "DELETE" });
			return { content: [{ type: "text", text: JSON.stringify(out).slice(0, 4000) }] };
		},
	});
	pi.registerTool({
		name: "dotz_ledger",
		label: "Dotz ledger",
		description: "The owner's list of what he must handle; the gateway tells him the day before a due date and in the morning, with no model call. action=add {what (up to 300 characters), due? (YYYY-MM-DD, local date), next? (the next step), mail? (the mail id when it comes from a mail summary)}; list {range? week = due within 7 days plus items with no due date; state? all also shows done and cancelled}: returns rows ready for a ```목록 block; done {id}; cancel {id}; edit {id, what?, due? (\"\" clears), next? (\"\" clears)}.",
		parameters: z.object({ action: z.enum(["add", "list", "done", "cancel", "edit"]), what: z.string().optional(), due: z.string().optional(), next: z.string().optional(), mail: z.string().optional(), project: z.string().optional(), id: z.string().optional(), range: z.enum(["week", "all"]).optional(), state: z.enum(["open", "all"]).optional() }),
		async execute(_id: string, p: any) {
			const { action, id, range, state, ...fields } = p;
			if (action === "edit") for (const k of ["due", "next"]) if (fields[k] === "") fields[k] = null;
			if (action === "list") {
				const out = await call(`/api/ledger?range=${range ?? "all"}&state=${state ?? "open"}`);
				return { content: [{ type: "text", text: String(out.text).slice(0, 3000) }] };
			}
			const out =
				action === "add" ? await call("/api/ledger", { method: "POST", body: JSON.stringify({ ...fields, session: process.env.DOTZ_CONV ?? "main" }) })
				: action === "edit" ? await call(`/api/ledger/${id}`, { method: "PATCH", body: JSON.stringify(fields) })
				: await call(`/api/ledger/${id}/${action}`, { method: "POST" });
			return { content: [{ type: "text", text: JSON.stringify(out).slice(0, 3000) }] };
		},
	});
	if (slimConv) return;
	pi.registerTool({
		name: "dotz_peer",
		label: "Dotz peer",
		description: `Other dotz gateways on the owner's tailnet. action=list; send {computer, text, target? (default chat)}; handoff {computer, owner_words (verbatim), note (work/repo/pushed branch/paths/next)}: only when owner explicitly asks to continue on another computer. Never include secrets. Continue incoming \`[peer handoff ...]\` here; never hand back.`,
		parameters: z.object({ action: z.enum(["list", "send", "handoff"]), computer: z.string().optional(), text: z.string().optional(), owner_words: z.string().optional(), note: z.string().optional(), target: z.string().optional() }),
		async execute(_id: string, p: any) {
			const reply = (t: string) => ({ content: [{ type: "text", text: t }] });
			const originOf = (u: string): string | undefined => { try { return new URL(u).origin; } catch { return undefined; } };
			try {
				const all = await call("/api/peers");
				const others: Array<{ name: string; url: string; online?: boolean }> = (Array.isArray(all) ? all : []).filter((c: any) => !c.self);
				if (p.action === "list") return reply(JSON.stringify(others.map(({ name, url, online }) => ({ name, url, online }))).slice(0, 4000));
				const want = String(p.computer ?? "").trim();
				const wantOrigin = originOf(want);
				const peer = others.find(c => c.name === want) ?? others.find(c => c.name.toLowerCase() === want.toLowerCase()) ?? (wantOrigin ? others.find(c => originOf(c.url) === wantOrigin) : undefined);
				if (!peer) return reply(`unknown computer "${want}"; other computers: ${others.map(c => c.name).join(", ") || "none"}`);
				const handoff = p.action === "handoff";
				const parts: string[] = handoff ? [p.owner_words, p.note] : [p.text];
				if (!parts.every(x => typeof x === "string" && x.trim())) return reply(handoff ? "owner_words and note required" : "text required");
				const known = ["hub-token", "peer-token"].map(f => { try { return readFileSync(join(DATA, "secrets", f), "utf8").trim(); } catch { return undefined; } });
				const secret = secretIn(parts.join("\n"), known);
				if (secret) return reply(`not sent: the text ${secret}. Leave secrets out; the other computer has its own.`);
				const body = handoff ? { action: "handoff", args: { owner_words: p.owner_words, note: p.note } } : { action: "message", args: { target: p.target ?? "chat", text: p.text } };
				const out = await call(`/api/peer/proxy?pc=${encodeURIComponent(originOf(peer.url) ?? peer.url)}&p=${encodeURIComponent("/api/peer/act")}`, { method: "POST", body: JSON.stringify(body) });
				return reply(`sent to ${peer.name}: ${JSON.stringify(out).slice(0, 1000)}`);
			} catch (e: any) {
				return reply(`not sent: ${e.message}`);
			}
		},
	});
	pi.registerTool({
		name: "dotz_lane",
		label: "Dotz session",
		description: "Headless sessions (multi-hour multi-step, or an owner-specified model via model+owner_message; <1h otherwise do yourself/subagents). launch {why, hours (>=1, or owner_asked_for_lane=true, or model+owner_message), name [a-z0-9-], title (2-4 plain words in owner's language; no keys/paths/codenames), cwd (abs), brief (<=8000 chars, paths only; 'Done when: <check>; ...' using command `<sh>` [stdout~\"re\"] | file <p> | url <https://...> [status=200] [body~\"re\"] | merged <o/r>#<N>; plain text only if owner_asked_for_lane), model? (e.g. anthropic/claude-opus-4-6:high), runtime? (optional explicit runtime: omo|omp|claude|agy; omit to auto-resolve the model's bound default runtime), owner_message? (inbox mid/message_id naming the model), worker_model? (Fable/max/xhigh only if owner_asked_for_fable), worker_runtime? (omo|omp|claude|agy), home? (ch:<id>), est? (% 5h, def 15), force? (after budget OK), computer? (dotz_peer, pushed branch), mode? (coding|assistant; def coding in git), relay? (direct|orchestrator)}; list; send {name, text} (resumes stopped); handover {name, text?}; stop {name}; mode {name, mode}; verify {name, text, force?} (Done-when on [done]; refused if unmerged).",
		parameters: z.object({ action: z.enum(["launch", "list", "send", "handover", "stop", "verify", "mode"]), why: z.string().optional(), hours: z.number().optional(), owner_asked_for_lane: z.boolean().optional(), name: z.string().optional(), title: z.string().optional(), kind: z.string().optional(), home: z.string().optional(), cwd: z.string().optional(), brief: z.string().optional(), text: z.string().optional(), model: z.string().optional(), runtime: z.enum(["omo", "omp", "claude", "agy"]).optional(), owner_message: z.string().optional(), worker_model: z.string().optional(), worker_runtime: z.enum(["omo", "omp", "claude", "agy"]).optional(), est: z.number().min(0).max(100).optional(), force: z.boolean().optional(), owner_asked_for_fable: z.boolean().optional(), computer: z.string().optional(), mode: z.enum(["coding", "assistant"]).optional(), relay: z.enum(["direct", "orchestrator"]).optional() }),
		async execute(_id: string, p: any) {
			const held = laneHeld(p.action) ?? restartHeld(p.action, DATA);
			if (held) return { content: [{ type: "text", text: held }] };
			if (p.action === "launch" && !String(p.title ?? "").trim()) return { content: [{ type: "text", text: "title required: use 2-4 plain words of the work in the owner's language (e.g. 디스코드 설정)" }] };
			const out =
				p.action === "launch" ? await call("/api/lanes", { method: "POST", body: JSON.stringify({ why: p.why, hours: p.hours, owner_asked_for_lane: p.owner_asked_for_lane, session: process.env.DOTZ_CONV ?? "main", name: p.name, title: p.title, kind: p.kind, home: p.home, cwd: p.cwd, brief: p.brief, model: p.model, runtime: p.runtime, owner_message: p.owner_message, worker_model: p.worker_model, worker_runtime: p.worker_runtime, est: p.est, force: p.force, owner_asked_for_fable: p.owner_asked_for_fable, computer: p.computer, mode: p.mode, relay: p.relay }) })
				: p.action === "list" ? await call("/api/lanes")
				: p.action === "send" ? await call(`/api/lanes/${p.name}/send`, { method: "POST", body: JSON.stringify({ text: p.text, session: process.env.DOTZ_CONV ?? "main" }) })
				: p.action === "handover" ? await call(`/api/lanes/${p.name}/handover`, { method: "POST", body: JSON.stringify({ text: p.text }) })
				: p.action === "verify" ? await call(`/api/lanes/${p.name}/verify`, { method: "POST", body: JSON.stringify({ text: p.text, force: p.force }) })
				: p.action === "mode" ? await call(`/api/lanes/${p.name}/mode`, { method: "POST", body: JSON.stringify({ mode: p.mode }) })
				: await call(`/api/lanes/${p.name}`, { method: "DELETE" });
			return { content: [{ type: "text", text: JSON.stringify(out).slice(0, 4000) }] };
		},
	});
	workerTool(pi, call);
	pi.registerTool({
		name: "dotz_watch",
		label: "Dotz watch",
		description: "0-LLM gateway watch. Set `label` (short Korean name); prefer exec `script` (abs) over `command`. Exit 0=ok; stdout=decisive lines only (no noise; stderr counts); bound net (`curl --max-time`); failures: `DOTZ_FAIL <kind>` ([a-z0-9-] <=20)+exit!=0; items: `DOTZ_ITEM <app>:<id>`; state in $DOTZ_WATCH_STATE_DIR. add {name [a-z0-9-], label, script|command, every_minutes (>=1, def 10), on: change|match|fail, pattern?, to: orchestrator|alert|chat|lane:<name>, cwd?, once?, timeout_seconds? (120), retry? {<kind>:[mins], []=wait approval}, approval_minutes? (2FA: DOTZ_APPROVED=1, print DOTZ_APPROVAL_USED, DOTZ_FAIL approval -> action=approve), app?|project?|internal?}; login keep: add {name, session_url, expect?, refresh_hours? (6), host?, profile?}; list; remove {name}; approve {name}.",
		parameters: z.object({ action: z.enum(["add", "list", "remove", "approve"]), timeout_seconds: z.number().optional(), retry: z.record(z.string(), z.array(z.number())).optional(), approval_minutes: z.number().optional(), once: z.boolean().optional(), name: z.string().optional(), label: z.string().optional(), command: z.string().optional(), script: z.string().optional(), every_minutes: z.number().optional(), on: z.enum(["change", "match", "fail"]).optional(), pattern: z.string().optional(), to: z.string().optional(), cwd: z.string().optional(), session_url: z.string().optional(), expect: z.string().optional(), refresh_hours: z.number().optional(), host: z.string().optional(), profile: z.string().optional(), app: z.string().optional(), project: z.string().optional(), internal: z.boolean().optional() }),
		async execute(_id: string, p: any) {
			const out =
				p.action === "add" ? await call("/api/watches", { method: "POST", body: JSON.stringify({ ...p, session: process.env.DOTZ_CONV ?? "main" }) })
				: p.action === "list" ? await call("/api/watches")
				: p.action === "approve" ? await call(`/api/watches/${p.name}/approve`, { method: "POST" })
				: await call(`/api/watches/${p.name}`, { method: "DELETE" });
			return { content: [{ type: "text", text: JSON.stringify(out).slice(0, 3000) }] };
		},
	});
	pi.registerTool({
		name: "dotz_schedule",
		label: "Dotz schedule",
		description: "Reminders, scheduled jobs, and checks (returned as inbox turns). action=add {name (required, <=40 chars in owner's language, what not when), kind (required: owner=reminder | task=scheduled work | check=quiet self-check, owner hears only [ask]/[fail]), text, at (ISO+offset) | in_minutes, every_minutes? (>=5), project?}; edit {id, name?, kind?, text?, at?, every_minutes?}; list; remove {id}.",
		parameters: z.object({ action: z.enum(["add", "edit", "list", "remove"]), name: z.string().optional(), kind: z.enum(["owner", "task", "check"]).optional(), text: z.string().optional(), at: z.string().optional(), in_minutes: z.number().optional(), every_minutes: z.number().optional(), project: z.string().optional(), id: z.string().optional() }),
		async execute(_id: string, p: any) {
			const refusal = scheduleAddRefusal(p);
			if (refusal) return { content: [{ type: "text", text: refusal }] };
			const out =
				p.action === "add" ? await call("/api/schedules", { method: "POST", body: JSON.stringify({ ...p, session: process.env.DOTZ_CONV ?? "main" }) })
				: p.action === "edit" ? await call(`/api/schedules/${p.id}`, { method: "PATCH", body: JSON.stringify({ name: p.name, kind: p.kind, text: p.text, at: p.at, every_minutes: p.every_minutes }) })
				: p.action === "list" ? await call("/api/schedules")
				: await call(`/api/schedules/${p.id}`, { method: "DELETE" });
			return { content: [{ type: "text", text: JSON.stringify(out).slice(0, 3000) }] };
		},
	});
}

// One hard step on a stronger model (hub/escalate.ts): sessions and conversations propose, the owner decides on a card.
function escalateTool(pi: any): void {
	const z = pi.zod;
	pi.registerTool({
		name: "dotz_escalate",
		label: "Dotz stronger model",
		description: "Propose ONE hard step on a stronger model {step, reason, est (% 5h window)}. Posts an owner decision card; one proposal per session. On yes, a new session runs that step and reports back.",
		parameters: z.object({ step: z.string(), reason: z.string(), est: z.number() }),
		async execute(_id: string, p: any) {
			const session = process.env.DOTZ_LANE ? `lane:${process.env.DOTZ_LANE}` : (process.env.DOTZ_CONV ?? "main");
			const out = await call("/api/escalate", { method: "POST", body: JSON.stringify({ step: p.step, reason: p.reason, est: p.est, session, cwd: process.cwd() }) });
			return { content: [{ type: "text", text: String(out.text ?? JSON.stringify(out)).slice(0, 1000) }] };
		},
	});
}

// A lane hands main one request only main can do; main's answer returns to the lane as a message (hub/lane-handback.ts). Workers never get it.
function mainTool(pi: any): void {
	const z = pi.zod;
	pi.registerTool({
		name: "dotz_main",
		label: "Dotz main",
		description: `Hand ${NAME}'s main session work only it can do (restart, release, another machine, another project); its answer comes back to you as a message. Results stay in your report; an owner's decision is an [ask]. Before ending a turn with [wait] on main, call this (or write the For line in the report).`,
		parameters: z.object({ text: z.string() }),
		async execute(_id: string, p: any) {
			const r = await call("/api/conv-sessions/main/send", { method: "POST", body: JSON.stringify({ text: p.text, from: `lane:${process.env.DOTZ_LANE}` }) }).catch(e => ({ error: e.message }));
			return { content: [{ type: "text", text: r.error ? `not sent: ${r.error}` : "sent to main; its answer comes back as a message" }] };
		},
	});
}

function laneSession(pi: any, withCompact = true): void {
	verifyTool(pi);
	mergeTool(pi);
	authTool(pi, process.env.DOTZ_LANE);
	escalateTool(pi);
	mainTool(pi);
	workerTool(pi, call);
	recallTool(pi, DATA);
	shortCache(pi);
	if (withCompact) registerCompact(pi, true);
}

function terminalClient(pi: any): void {
	const z = pi.zod;
	let stream: AbortController | undefined;
	let sessionKey = "";

	const show = (text: string) => pi.sendMessage({ customType: "dotz", content: text, display: true });
	const subscribe = async () => {
		const h = hub()!;
		const controller = new AbortController();
		stream = controller;
		const r = await fetch(`${h.url}/api/events`, { headers: { "x-dotz-token": h.token }, signal: controller.signal });
		const reader = r.body!.getReader();
		const decoder = new TextDecoder();
		let buffer = "";
		void (async () => {
			try {
				for (;;) {
					const { done, value } = await reader.read();
					if (done) break;
					buffer += decoder.decode(value, { stream: true });
					let cut: number;
					while ((cut = buffer.indexOf("\n\n")) >= 0) {
						const data = buffer.slice(0, cut).split("\n").filter(l => l.startsWith("data: ")).map(l => l.slice(6)).join("\n");
						buffer = buffer.slice(cut + 2);
						if (!data) continue;
						const e = JSON.parse(data);
						if (e.kind === "out" && (e.target === "terminal" || e.target === "alert")) show(`${NAME}${e.target === "alert" ? " (알림)" : ""}: ${e.text}`);
					}
				}
			} catch (error) {
				if (!controller.signal.aborted) show(`${NAME} 연결이 끊겼습니다 (${String(error)}). "${NAME}모드 켜"로 다시 연결하세요.`);
			}
		})();
	};
	const on = async (ctx: any) => {
		await ensureGateway();
		sessionKey = ctx.sessionManager?.getSessionId?.() ?? `pid-${process.pid}`;
		await call("/api/attach", { method: "POST", body: JSON.stringify({ session: sessionKey, cwd: ctx.cwd }) });
		stream?.abort();
		await subscribe();
		const s = await call("/api/state?limit=0");
		return `${NAME}모드 켜짐: 이 터미널은 게이트웨이의 ${NAME}와(과) 연결됐습니다. 입력은 ${NAME}에게 전달되고 답은 여기에 표시됩니다 ("${NAME}모드 꺼"로 해제). 오케스트레이터 ${s.orchestrator.status}, 디스코드 ${s.discord.enabled ? (s.discord.connected ? "연결됨" : "연결 중") : "미설정"}, 세션 ${s.lanes.length}개.`;
	};
	const off = async () => {
		stream?.abort();
		stream = undefined;
		await call("/api/attach", { method: "POST", body: JSON.stringify({ session: sessionKey, detach: true }) }).catch(() => undefined);
		return `${NAME}모드 꺼짐: 이 터미널은 다시 일반 omp 대화입니다. 게이트웨이와 ${NAME}는(은) 계속 동작합니다.`;
	};

	pi.on("input", async (event: any) => {
		if (!stream || event?.source !== "interactive") return;
		const text = String(event.text ?? "").trim();
		if (!text) return;
		if (OFF.test(text)) {
			show(await off());
			return { handled: true };
		}
		if (staysInTerminal(text)) return;
		await call("/api/message", { method: "POST", body: JSON.stringify({ text, channel: "terminal" }) });
		return { handled: true };
	});
	pi.on("session_shutdown", () => stream?.abort());

	pi.registerCommand("dotz", {
		description: `${NAME}모드: /dotz on|off|status`,
		handler: async (args: unknown, ctx: any) => {
			const a = String(args ?? "").trim() || "status";
			const out = a === "on" ? await on(ctx) : a === "off" ? await off() : JSON.stringify((await call("/api/state?limit=0").catch((e: Error) => ({ error: e.message }))), null, 1).slice(0, 1500);
			ctx.ui.notify(out, "info");
		},
	});
	pi.registerTool({
		name: "dotz_mode",
		label: "Dotz mode",
		description: `${NAME}모드 (dotz mode). Call action=on when the user says ${NAME}모드 켜 / dotz on: this terminal then forwards the user's input to the always-on ${NAME} gateway orchestrator. action=off stops it; status shows the gateway state.`,
		parameters: z.object({ action: z.enum(["on", "off", "status"]) }),
		async execute(_id: string, p: any, _s: unknown, _u: unknown, ctx: any) {
			const out = p.action === "on" ? await on(ctx) : p.action === "off" ? await off() : JSON.stringify(await call("/api/state?limit=0"), null, 1).slice(0, 1500);
			return { content: [{ type: "text", text: `${out}\n(Reply to the user in one short sentence; do not repeat this text.)` }] };
		},
	});
}

// A fallback entry that bills through its own API key runs as a provider of its own (hub/fallback.ts keyEnv): the gateway
// describes it in DOTZ_KEY_PROVIDER (no secret) and hands the key over in DOTZ_KEY_VALUE. The key is registered as a literal
// and both variables leave the environment at once, so no tool command or task worker this process starts can read it.
// An entry with `workers` on (DOTZ_KEY_WORKERS) keeps the provider spec and the key's file name (no secret) in the environment
// for the task workers it starts; a worker's extension (`worker`) registers the provider with the key read from <data dir>/secrets.
const KEY_FILE_NAME = /^(?!\.)[\w.-]*api[-_]?key[\w.-]*$/i;
function readSecret(file: string): string | undefined {
	try {
		return KEY_FILE_NAME.test(basename(file)) ? readFileSync(join(DATA, "secrets", basename(file)), "utf8").trim() : undefined;
	} catch {
		return undefined;
	}
}
export function keyProvider(pi: any, worker = false): void {
	const raw = process.env.DOTZ_KEY_PROVIDER;
	const file = process.env.DOTZ_KEY_FILE;
	const workers = process.env.DOTZ_KEY_WORKERS === "1" && Boolean(file);
	const key = process.env.DOTZ_KEY_VALUE || (worker && workers ? readSecret(file!) : undefined);
	delete process.env.DOTZ_KEY_VALUE;
	if (!workers) for (const k of ["DOTZ_KEY_PROVIDER", "DOTZ_KEY_FILE", "DOTZ_KEY_WORKERS"]) delete process.env[k];
	if (!raw || !key) return;
	const { id, baseUrl, api, models } = JSON.parse(raw);
	pi.registerProvider(id, { baseUrl, api, apiKey: key, models });
	if (!worker) holdWorkOnApiKey(pi, workers);
	else reportKeySpend(pi, file!);
}
// A worker's requests count against the key's cap and monthly pool, shared with its orchestrator or session (hub/fallback.ts spendOnKey).
function reportKeySpend(pi: any, file: string): void {
	pi.on("turn_end", (e: any) => {
		const u = e?.message?.role === "assistant" ? e.message.usage : undefined;
		if (!u) return;
		const tokens = (u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0) + (u.output ?? 0);
		if (tokens > 0) void call("/api/fallback-spend", { method: "POST", body: JSON.stringify({ key_file: file, tokens, usd: u.cost?.total }) }).catch(() => {});
	});
}

import { blockedBy, isMain } from "./guard-config.ts";
import { holdWorkOnApiKey, laneHeld } from "./apikey-hold.ts";
import { holdOnRestart, restartHeld } from "./restart-hold.ts";

export { isMain };

// OmO (senpi) gives extensions no zod and takes plain JSON Schema tool parameters: the same tool definitions are built
// with the JSON Schema builder there (schema.ts).
function compatHost(pi: any): any {
	if (pi.zod) return pi;
	const register = pi.registerTool.bind(pi);
	return Object.assign(Object.create(pi), { zod: jsonZod, registerTool: (tool: any) => register({ ...tool, parameters: params(tool.parameters) }) });
}

/** The dotz tools of an orchestrator, conversation or lane session (by DOTZ_LANE / DOTZ_ORCHESTRATOR) for a host that runs no extension: the MCP server (mcp-server.ts) registers the same definitions; their session hooks never fire there. */
export function sessionTools(host: any): void {
	const pi = compatHost(host);
	if (process.env.DOTZ_LANE) laneSession(pi);
	else if (process.env.DOTZ_ORCHESTRATOR === "1") orchestratorTools(pi);
}

const PIN_ENV = "SENPI_CLAUDE_SDK_OAUTH_PINNED_ACCOUNT";
const FALLBACK_ENV = "SENPI_CLAUDE_SDK_OAUTH_ACCOUNT_FALLBACK";

// The account to run the next turn on: the hub's decision (owner's rules and script, hub/account-rules.ts), waiting at most the
// script's timeout + 1 s; <DATA>/account.json, the account the hub last settled on, when the hub does not answer.
async function accountNow(): Promise<{ account?: string; hard: boolean }> {
	const script = (() => {
		try {
			return JSON.parse(readFileSync(join(DATA, "accounts", "rules.json"), "utf8")).script;
		} catch {
			return undefined;
		}
	})();
	const wait = (script ? (typeof script.timeout_ms === "number" && script.timeout_ms > 0 ? script.timeout_ms : 5000) : 0) + 1000;
	try {
		const r = await call("/api/accounts/check", { method: "POST", body: "{}", signal: AbortSignal.timeout(wait) });
		if (typeof r?.account === "string" && r.account) return { account: r.account, hard: r.hard === true };
	} catch {}
	try {
		const s = JSON.parse(readFileSync(join(DATA, "account.json"), "utf8"));
		return { ...(typeof s.account === "string" && s.account ? { account: s.account } : {}), hard: s.hard === true };
	} catch {
		return { hard: false };
	}
}

// Every OmO process dotz started (orchestrator, lanes and their task workers, which inherit DOTZ_RUNTIME) re-pins its Claude
// account at the start of each turn, so a switch reaches it without a restart: OmO's anthropic-subscription stream re-reads
// the variable on every request. turn_start is awaited before the request is built, in the worker's own session too.
function followAccount(pi: any): void {
	if (process.env.DOTZ_RUNTIME !== "omo") return;
	pi.on("turn_start", async () => {
		const { account, hard } = await accountNow();
		if (account) process.env[PIN_ENV] = account;
		// 고정 mode: OmO may not move a request to another account while the pinned one is blocked
		if (hard) process.env[FALLBACK_ENV] = "0";
		else if (process.env[FALLBACK_ENV] === "0") delete process.env[FALLBACK_ENV];
	});
}

function ompSession(pi: Host): void {
	const lane = process.env.DOTZ_LANE;
	const { main, workers, gateway } = ompHosts(pi, { topLevel: true });
	keepClaudeAiConnectorsOff();
	refuseInSubagents(pi, gateway);
	keyProvider(pi, !process.env.DOTZ_KEY_VALUE);
	installTaskCap(workers);
	registerCompact(main, Boolean(lane));
	const running = installGuard(main);
	installHarnessTools(main);
	installOwnerValues(main);
	if (!lane) main.on("session_start", () => pi.setSessionName?.("Dotz mode"));
	holdOnRestart(pi, DATA, lane, running);
	enforceRules(pi);
	workerGuard(workers);
	installSubagentGuard(workers);
	installSubagentBrief(workers);
	installOutputCap(lane ? pi : workers, process.env, true);
	installCompactKept(pi);
	if (lane) laneSession(main, false);
	else { installEffortBound(main, join(DATA, "effort-bound.json")); orchestratorTools(main, false); }
	shortCache(workers, "sub");
}

export default function dotz(host: any) {
	const pi = compatHost(host);
	followAccount(pi);
	if (process.env.DOTZ_CROSS_WORKER) {
		installCrossWorkerSession(pi, { enforceRules, workerGuard, installOutputCap, installTaskCap, installCompactKept, shortCache, keepClaudeAiConnectorsOff, keyProvider });
		return;
	}
	if (process.env.DOTZ_RUNTIME === "omp" && (process.env.DOTZ_LANE || process.env.DOTZ_ORCHESTRATOR === "1")) return ompSession(pi);
	// An OmO task worker of a lane or of the orchestrator (a child process with its parent's environment, hub/runtime/omo.ts
	// WORKER_TASK; OmO sets OMO_SENPI_TASK_DEPTH): the owner's rules, the output caps and the 5-minute cache, none of the
	// parent's tools or commands except the deferred dotz_recall (no prompt growth: no schema until tool search finds it).
	if ((process.env.DOTZ_LANE || process.env.DOTZ_ORCHESTRATOR === "1") && process.env.OMO_SENPI_TASK_DEPTH) {
		keepClaudeAiConnectorsOff();
		keyProvider(pi, true);
		recallTool(pi, DATA);
		installTaskCap(pi);
		installBgGuard(pi);
		enforceRules(pi);
		workerGuard(pi);
		installOutputCap(pi);
		installCompactKept(pi);
		return shortCache(pi, "sub");
	}
	keyProvider(pi);
	if (process.env.DOTZ_LANE || process.env.DOTZ_ORCHESTRATOR === "1") registerCompact(pi, Boolean(process.env.DOTZ_LANE));
	// Worker guard and harness commands run in every session (interactive, orchestrator, lane), each skipping itself when the
	// owner's original ~/.omp extension of the same name is installed (guard-config.ts installedOriginal).
	const running = installGuard(pi);
	const terminal = process.env.DOTZ_LANE || process.env.DOTZ_ORCHESTRATOR === "1" ? undefined : ompHosts(pi);
	if (terminal) refuseInSubagents(pi, terminal.gateway);
	installHarnessTools(terminal?.main ?? pi);
	installOwnerValues(pi);
	if (process.env.DOTZ_LANE) {
		keepClaudeAiConnectorsOff();
		holdOnRestart(pi, DATA, process.env.DOTZ_LANE, running);
		enforceRules(pi);
		installOutputCap(pi);
		installCompactKept(pi);
		return laneSession(pi, false);
	}
	// Action methods such as setLabel only work once the session is bound (OmO throws during extension loading).
	// OmO's setLabel(entryId, label) labels a transcript entry, so the one-argument call failed there on every start
	// ("Entry Dotz mode not found" in the terminal view); OmO names the session with setSessionName instead.
	pi.on("session_start", () => (process.env.DOTZ_RUNTIME === "omo" ? pi.setSessionName?.("Dotz mode") : pi.setLabel?.("Dotz mode")));
	if (process.env.DOTZ_ORCHESTRATOR === "1") {
		keepClaudeAiConnectorsOff();
		holdOnRestart(pi, DATA, undefined, running);
		enforceRules(pi);
		installCompactKept(pi);
		installEffortBound(pi, join(DATA, "effort-bound.json"));
		orchestratorTools(pi, false);
	}
	else if (terminal) terminalClient(terminal.main);
}
