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
import { clearReview, mergeGate, recordReview, Refusal, type Scope } from "../hub/mergegate.ts";
import { MAIL_TURN_MARK, mailTurnDeny, prepareCommitIdentity, publicPostDeny, systemDeny } from "../hub/systemdeny.ts";
import { lockedCodeDir } from "../hub/selfupdate-local.ts";
import { loadPlugins, pluginDeny } from "../hub/plugins.ts";
import { createRefusals } from "./refusals.ts";
import { installMailTurn } from "./mail-turn.ts";
import { connectText, type ConnectView } from "./connect-view.ts";
import { staysInTerminal } from "./terminal-input.ts";
import { installCompactKept } from "./compact-kept.ts";
import { defaultDataDir, dryRun, hubPid, liveDataDir, liveWrite, throwawayReason } from "../hub/live-guard.ts";
import { codeLockReason, installGuard, installSubagentGuard, netSessionBlock, projectWriteBlock } from "./guard.ts";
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
import { formatChannelsList, formatConvHistory, formatConvList, formatLanesList, formatSchedulesList, formatWatchesList, validateConvParams, validateLaneParams } from "./tool-format.ts";
import { wrapDotzTool } from "./tool-normalize.ts";
import { secretIn } from "./peer-secrets.ts";
import { recallTool } from "./recall-tool.ts";
import { scheduleAddRefusal } from "./schedule-tool.ts";
import { type Host, ompHosts, refuseInSubagents } from "./omp-host.ts";
import { followAccount, installCrossWorkerSession, shellText, workerGuard, workerTool } from "./worker-tool.ts";
import { spaceTool } from "./space-tool.ts";
import { networkTool } from "./network-tool.ts";
import { orderTool } from "./order-tool.ts";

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
export { shellText };

// A test, probe or hand-started copy (hub/live-guard.ts): read once per call, since hub.pid changes with the gateway.
const throwaway = () => throwawayReason({ hubPid: hubPid(DATA) });

const READ_ONLY_TOOLS = new Set(["read", "grep", "find", "glob", "read_file", "list_dir", "grep_search", "find_by_name"]);
const PEER_HANDOFF_RE = /\[peer handoff from [^\]]+\]/i;

export function installTurnLocks(pi: any): void {
	let keepaliveTurn = false, peerHandoffTurn = false;
	pi.on("input", (event: any) => {
		const raw = String(event?.text ?? "");
		keepaliveTurn = raw.trim() === "[keepalive]";
		if (PEER_HANDOFF_RE.test(raw)) peerHandoffTurn = true;
	});
	pi.on("agent_end", () => { keepaliveTurn = false; peerHandoffTurn = false; });
	pi.on("tool_call", (event: any) => {
		if (keepaliveTurn) return { block: true, reason: "Blocked by dotz: [keepalive] turn allows no tool calls; reply `ok` only." };
		const tool = String(event?.toolName ?? "").toLowerCase().replace(/^mcp_+dotz_+/, "");
		if (peerHandoffTurn && tool === "dotz_peer" && String(event?.input?.action ?? "").trim().toLowerCase() === "handoff") {
			return { block: true, reason: "Blocked by dotz: incoming [peer handoff from ...] turn cannot bounce work back via dotz_peer action=handoff; continue the work here." };
		}
	});
}

function hasConfiguredPeers(dir = dataDir()): boolean {
	const readOpt = (p: string): string => { try { return readFileSync(p, "utf8"); } catch { return ""; } };
	try {
		const cfg = JSON.parse(readOpt(join(dir, "config.json")) || "{}");
		if ((Array.isArray(cfg?.web?.peers) && cfg.web.peers.length > 0) || cfg?.jandi?.self_chat) return true;
		const bound = JSON.parse(readOpt(join(dir, "secrets", "peer-pairs", "bound.json")) || "{}");
		if (bound && typeof bound === "object" && Object.keys(bound).length > 0) return true;
	} catch { return false; }
	return readOpt(join(dir, "secrets", "peer-token")).trim().length > 0;
}

function enforceRules(pi: any): void {
	let ready = false;
	const refusals = createRefusals();
	installTurnLocks(pi);
	installMailTurn(pi, MAIL_TURN_MARK, mailTurnDeny);
	const pluginLog = (line: string) => {
		try {
			appendFileSync(join(DATA, "hub.log"), `${new Date().toISOString()} agent ${process.pid}: ${line}\n`);
		} catch (error) {
			console.error(`dotz: ${line} (hub.log not written: ${error})`);
		}
	};
	const loading = loadPlugins(DATA, pluginLog).then(() => void (ready = true));
	const check = (event: any) => {
		const toolName = String(event?.toolName ?? "");
		if (READ_ONLY_TOOLS.has(toolName.toLowerCase())) return;
		const copy = throwaway();
		const live = copy ? liveWrite(event, [...new Set([liveDataDir(DATA), defaultDataDir()].filter((d): d is string => Boolean(d)))]) : undefined;
		if (live) return { block: true, reason: `Blocked by dotz: this session is a throwaway (${copy}) and may not change the owner's live state: ${live}. Set DOTZ_ALLOW_LIVE=1 for a deliberate live run.` };
		if (process.env.DOTZ_ORCHESTRATOR === "1" || process.env.DOTZ_LANE || process.env.DOTZ_CROSS_WORKER) {
			const locked = lockedCodeDir(DATA);
			const refused = locked && codeLockReason(toolName, event?.input, process.cwd(), locked);
			if (refused) return { block: true, reason: refused };
		}
		const projWrite = projectWriteBlock({ tool: toolName, input: event?.input, cwd: process.cwd(), dataDir: DATA });
		if (projWrite) return { block: true, reason: refusals.say(projWrite) };
		const command = shellText(event);
		if (command === undefined) return;
		const system = systemDeny(command);
		if (system) return { block: true, reason: `Blocked by dotz: ${system}.` };
		const send = replySendDeny(toolName, event?.input);
		if (send) return { block: true, reason: refusals.say(send) };
		const post = publicPostDeny(command, DATA, process.cwd());
		if (post) return { block: true, reason: refusals.say(`Blocked by dotz: ${post}.`) };
		const plugin = pluginDeny(command, DATA);
		if (plugin) return { block: true, reason: refusals.say(plugin) };
		const file = join(DATA, "RULES.md");
		const reason = blockedByRulesFile(command, file);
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

let hubCache: { dir: string; url: string; token: string } | undefined;
function hub(refresh = false): { url: string; token: string } | undefined {
	if (!refresh && hubCache && hubCache.dir === DATA) return hubCache;
	try {
		const cfg = JSON.parse(readFileSync(join(DATA, "config.json"), "utf8"));
		hubCache = { dir: DATA, url: `http://127.0.0.1:${process.env.DOTZ_PORT ?? cfg.web?.port ?? 7420}`, token: readFileSync(join(DATA, "secrets", "hub-token"), "utf8").trim() };
		return hubCache;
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
	let data: any = {};
	if (text) {
		try {
			data = JSON.parse(text);
		} catch {
			// Non-JSON gateway or proxy response: preserve HTTP status for callers like authTool
			if (!r.ok) throw Object.assign(new Error(text.slice(0, 200) || `${r.status}`), { status: r.status });
			throw new Error(`Invalid JSON response from gateway (${r.status}): ${text.slice(0, 200)}`);
		}
	}
	if (!r.ok) throw Object.assign(new Error(data.error ?? data.reason ?? `${r.status}`), { status: r.status });
	return data;
}

const okOut = (text: string) => ({ content: [{ type: "text", text }] });
const errOut = (text: string) => ({ content: [{ type: "text", text }], isError: true });
const clipJson = (v: unknown, max = 4000): string => {
	const s = JSON.stringify(v);
	return s.length > max ? `${s.slice(0, max)}…[truncated ${s.length - max} chars]` : s;
};
const PEERS_TTL_MS = 15_000;
type PeerInfo = { name: string; url: string; online?: boolean; self?: boolean };
let peersCache: { url: string; at: number; peers: PeerInfo[] } | undefined;
async function listPeers(force = false): Promise<PeerInfo[]> {
	const base = hub()?.url ?? "", now = Date.now();
	if (!force && peersCache && peersCache.url === base && now - peersCache.at < PEERS_TTL_MS) return peersCache.peers;
	const all = await call("/api/peers");
	const peers: PeerInfo[] = Array.isArray(all) ? all : [];
	return (peersCache = { url: base, at: now, peers }).peers;
}

type AuthParams = { site: string; kind: "secret" | "otp" | "approve" | "form"; fields?: string[]; form?: { type: string; label?: string; optional?: boolean; mask?: boolean }[]; remember?: boolean; purpose: string; target?: string; timeout_minutes?: number; from_mail?: string; mail_account?: string; mail_minutes?: number };

function authTool(pi: any, lane?: string): void {
	const z = pi.zod;
	pi.registerTool({
		name: "dotz_auth",
		label: "Dotz auth",
		exposure: "search",
		description: `Web-app login/secret/PII prompt (NEVER ask/accept in chat; trigger 2FA once). secret->0600 JSON; form->JSON; otp (from_mail/mail_minutes)->1x take; approve->push/FIDO. site=[a-z0-9._-], 1-line purpose, ${lane ? "lane Discord+web." : "target def chat."}`,
		parameters: z.object({
			site: z.string(), kind: z.enum(["secret", "otp", "approve", "form"]),
			fields: z.array(z.enum(["username", "password", "code"])).optional(),
			form: z.array(z.object({ type: z.enum(FIELD_TYPES), label: z.string().optional(), optional: z.boolean().optional(), mask: z.boolean().optional() })).optional(),
			remember: z.boolean().optional(), purpose: z.string(), ...(lane ? {} : { target: z.string().optional() }),
			timeout_minutes: z.number().min(1).max(30).optional(), from_mail: z.string().optional(),
			mail_account: z.string().optional(), mail_minutes: z.number().min(1).max(60).optional(),
		}),
		async execute(_id: string, p: AuthParams, signal?: AbortSignal) {
			const takeText = (what: string, takePath: string) => okOut(`The ${what} OTP code is ready. Take it once, within 5 minutes, and pipe it straight into the consumer without printing it: curl -s -H "x-dotz-token: $(cat ${join(DATA, "secrets", "hub-token")})" ${hub()?.url ?? ""}${takePath}`);
			let purpose = p.purpose;
			if (p.kind === "otp" && p.from_mail) {
				const miss = await call("/api/auth/mail-code", { method: "POST", body: JSON.stringify({ site: p.site, from: p.from_mail, account: p.mail_account, minutes: p.mail_minutes }), signal }).then(
					(m: { ok?: boolean; id?: string; take?: string; reason?: string; detail?: string }) => (m.ok && m.id ? { take: m.take ?? `/api/auth/${m.id}/take` } : { why: m.detail ?? m.reason ?? "no result" }),
					(e: unknown) => ({ why: e instanceof Error ? e.message : "unavailable" }),
				);
				if ("take" in miss && typeof miss.take === "string") return takeText(`${p.site} (from mail)`, miss.take);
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
				return okOut(`Auth request for ${p.site} cancelled (this call was aborted).`);
			};
			for (;;) {
				if (signal?.aborted) return cancel();
				let r: { status: string; path?: string; take?: string; keys?: string[]; once?: boolean; error?: string };
				try {
					r = await call(`/api/auth/${id}?wait=50`, { signal, timeoutMs: 65_000 });
				} catch (e: unknown) {
					if (signal?.aborted) return cancel();
					if (e instanceof Error && "status" in e && e.status === 404) return okOut(`Auth request for ${p.site} was lost (the gateway restarted). Ask again if it is still needed.`);
					throw e;
				}
				if (r.status === "pending") continue;
				if (r.status === "entered" && p.kind === "form") return okOut(`The owner filled in the ${p.site} form. Stored encrypted at ${r.path}, a JSON object {${(r.keys ?? []).join(", ")}}${r.once ? "; one-time: the gateway removes it within an hour, you delete it right after use" : "; kept for reuse"}. Read it at run time with \`bun ${join(PKG, "hub", "secrets-cli.ts")} get ${relative(join(DATA, "secrets"), r.path ?? "")} [field]\` piped straight into what needs it; never put the values in prompts, briefs, reports, logs or chat.`);
				if (r.status === "entered" && p.kind !== "otp") {
					const fields = (p.fields ?? (p.kind === "secret" ? ["username", "password"] : [])).join(", ");
					return okOut(`The owner entered the ${p.site} credentials. Stored encrypted at ${r.path}, a JSON object {${fields}}. Read it at run time with \`bun ${join(PKG, "hub", "secrets-cli.ts")} get ${relative(join(DATA, "secrets"), r.path ?? "")} [field]\` piped straight into what needs it; never put the values in prompts, briefs, reports or logs.`);
				}
				if (r.status === "entered") return okOut(`The owner entered the ${p.site} OTP code. Take it once, within 5 minutes, and pipe it straight into the consumer without printing it: curl -s -H "x-dotz-token: $(cat ${join(DATA, "secrets", "hub-token")})" ${hub()?.url ?? ""}${r.take ?? `/api/auth/${id}/take`}`);
				if (r.status === "failed") return okOut(`The owner answered the ${p.site} request, but the gateway could not store it (${r.error ?? "store failed"}). Nothing was saved; tell the owner, and ask again once that is fixed.`);
				return okOut(`Auth request for ${p.site}: ${r.status}.`);
			}
		},
	});
}

async function ensureGateway(): Promise<void> {
	try { await call("/api/health"); return; } catch { spawn("bun", [join(PKG, "hub", "main.ts")], { detached: true, stdio: "ignore", env: process.env }).unref(); }
	for (let i = 0; i < 60; i++) {
		await Bun.sleep(250);
		if (await call("/api/health").then(() => true, () => false)) return;
	}
	throw new Error("gateway did not start (see ~/.dotz/hub.log)");
}

function ledger(): string {
	let tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
	const cfgPath = join(DATA, "config.json");
	if (existsSync(cfgPath)) { try { tz = JSON.parse(readFileSync(cfgPath, "utf8")).identity?.timezone || tz; } catch (e) { if (!(e instanceof SyntaxError)) throw e; } }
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
		description: "Run git check (tests/build/lint, not live state) w/ 6h pass cache (same HEAD/diff/env; fails re-run). 15m cap.",
		parameters: z.object({ command: z.string(), cwd: z.string(), env: z.array(z.string()).optional() }),
		async execute(_id: string, p: { command: string; cwd: string; env?: string[] }, signal?: AbortSignal) {
			const r = await runWithReceipt({ ...p, signal });
			return okOut(summarize(r));
		},
	});
}

// Connecting a messenger from the conversation: the same flow as the web settings (hub/onboarding.ts); the hub messages `target` when the owner has a step.
function connectTool(pi: any): void {
	const z = pi.zod;
	pi.registerTool({
		name: "dotz_connect",
		label: "Dotz connect",
		exposure: "search",
		description: "Connect messenger (start/continue/status/cancel). Returns state/step/choices; never tokens.",
		parameters: z.object({ messenger: z.enum(["discord", "jandi", "slack", "telegram"]), action: z.enum(["start", "continue", "status", "cancel"]), target: z.string(), choice: z.string().optional() }),
		async execute(_id: string, p: { messenger: string; action: string; target: string; choice?: string }) {
			const base = `/api/onboarding/${encodeURIComponent(p.messenger)}`;
			const post = (path: string, body?: unknown) => call(`${base}/${path}`, { method: "POST", ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
			let view: ConnectView;
			if (p.action === "start") view = await post("start", { notify: p.target });
			else if (p.action === "continue") view = await post("continue", p.choice ? { choice: p.choice } : undefined);
			else if (p.action === "cancel") view = await post("cancel");
			else if (p.action === "status") view = await call(base);
			else return errOut(`Invalid action: ${String(p.action)}`);
			return okOut(connectText(view));
		},
	});
}

// Landing reviewed work (hub/mergegate.ts): the verdict is pinned to the commit it read, the merge to that commit and green CI.
function mergeTool(pi: any): void {
	const z = pi.zod;
	pi.registerTool({
		name: "dotz_merge",
		label: "Dotz merge",
		exposure: "search",
		description: "Land reviewed work. review {verdict CLEAR|BLOCK, pr?, sha?, scope? personal refused->custom}; clear; merge (pr->gh squash w/ CLEAR+CI; else ff into).",
		parameters: z.object({ action: z.enum(["review", "merge", "clear"]), cwd: z.string(), verdict: z.enum(["CLEAR", "BLOCK"]).optional(), pr: z.string().optional(), sha: z.string().optional(), scope: z.enum(["universal", "personal"]).optional(), into: z.string().optional() }),
		async execute(_id: string, p: { action: "review" | "merge" | "clear"; cwd: string; verdict?: "CLEAR" | "BLOCK"; pr?: string; sha?: string; scope?: Scope; into?: string }) {
			try {
				if (p.action === "clear") return okOut(await clearReview({ cwd: p.cwd, pr: p.pr }));
				if (p.action === "review") {
					if (!p.verdict) throw new Refusal("action=review needs verdict");
					return okOut(await recordReview({ cwd: p.cwd, verdict: p.verdict, pr: p.pr, sha: p.sha, scope: p.scope }));
				}
				if (p.action === "merge") return okOut(await mergeGate({ cwd: p.cwd, pr: p.pr, into: p.into }));
				return errOut(`Invalid action: ${String(p.action)}`);
			} catch (e) {
				if (e instanceof Refusal) return errOut(`MERGE_REFUSED ${e.message}`);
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

const isSlimConv = (): boolean => {
	const conv = process.env.DOTZ_CONV;
	return !process.env.DOTZ_LANE && (conv === "quick" || Boolean(conv?.startsWith("mail:")));
};

const isShortCacheEnv = (): boolean => {
	const conv = process.env.DOTZ_CONV ?? process.env.DOTZ_CONV_KEY;
	return process.env.DOTZ_SHORT_CACHE === "1" || process.env.DOTZ_EPHEMERAL === "1" || conv === "quick" || Boolean(conv?.startsWith("mail:")) || Boolean(conv?.startsWith("ephemeral:"));
};

function orchestratorTools(pi: any, withCompact = true): void {
	const z = pi.zod, slimConv = isSlimConv();
	if (!slimConv) { verifyTool(pi); mergeTool(pi); authTool(pi); escalateTool(pi); connectTool(pi); }
	recallTool(pi, DATA); if (withCompact) registerCompact(pi, false);
	if (isShortCacheEnv()) shortCache(pi);
	pi.registerTool({
		name: "dotz_send",
		label: "Dotz send",
		description: `Send as ${NAME} or edit via update_key. target: chat|dm|worklog|alert|lane:<n>|ch:<id>|th:<id>|web|terminal. \`[file] /abs/path\` attaches; resolves=[ask]|"*". No secrets.`,
		parameters: z.object({ target: z.string(), text: z.string(), reply_to: z.string().optional(), update_key: z.string().optional(), resolves: z.string().optional() }),
		async execute(_id: string, p: any) {
			// The hub refuses a conversation session's post into another conversation (hub/routes.ts /api/send).
			const r = await call("/api/send", { method: "POST", body: JSON.stringify({ ...p, session: process.env.DOTZ_CONV ?? "main" }) });
			return r.delivered ? okOut(`sent to ${p.target}`) : errOut(`not delivered: ${r.reason}`);
		},
	});
	pi.registerTool({
		name: "dotz_conv",
		label: "Dotz conversations",
		description: `${NAME} sessions: list; read {key,limit?}; send {key,text,back?,quiet?} (scoped->main only; no loops).`,
		parameters: z.object({ action: z.enum(["list", "read", "send"]), key: z.string().optional(), text: z.string().optional(), limit: z.number().min(1).max(40).optional(), back: z.boolean().optional(), quiet: z.boolean().optional() }),
		async execute(_id: string, p: any) {
			const from = process.env.DOTZ_CONV ?? "main";
			if (p.action === "list") return okOut(formatConvList(await call("/api/conv-sessions")));
			const bad = validateConvParams(p);
			if (bad) return errOut(bad);
			const enc = encodeURIComponent(String(p.key).trim());
			const out = p.action === "read"
				? await call(`/api/conv-sessions/${enc}/history?limit=${p.limit ?? 20}`).catch(e => ({ error: e.message }))
				: await call(`/api/conv-sessions/${enc}/send`, { method: "POST", body: JSON.stringify({ text: p.text, from, back: p.back, quiet: p.quiet }) }).catch(e => ({ error: e.message }));
			if (out && typeof out === "object" && "error" in out) return errOut(clipJson(out));
			return okOut(p.action === "read" ? formatConvHistory(out) : clipJson(out));
		},
	});
	pi.registerTool({
		name: "dotz_ledger",
		label: "Dotz ledger",
		exposure: "search",
		description: "Owner due-date tasks (0-LLM reminders). add {what<=300c, due YYYY-MM-DD}; list; done/cancel {id}; edit {id, due/next \"\" clears}.",
		parameters: z.object({ action: z.enum(["add", "list", "done", "cancel", "edit"]), what: z.string().optional(), due: z.string().optional(), next: z.string().optional(), mail: z.string().optional(), project: z.string().optional(), id: z.string().optional(), range: z.enum(["week", "all"]).optional(), state: z.enum(["open", "all"]).optional() }),
		async execute(_id: string, p: any) {
			const { action, id, range, state, ...fields } = p;
			if (action === "list") {
				const out = await call(`/api/ledger?range=${range ?? "all"}&state=${state ?? "open"}`);
				const items = Array.isArray(out?.items) ? out.items : [];
				const formatted = items.length
					? items
							.map((x: any) => {
								const id = typeof x?.id === "string" && x.id ? `[${x.id}] ` : "";
								const what = String(x?.what ?? "").replace(/\s*[|\n]\s*/g, " ");
								const next = typeof x?.next === "string" && x.next.trim() ? x.next.replace(/\s*[|\n]\s*/g, " ") : "";
								const kind = typeof x?.source?.kind === "string" ? x.source.kind : "";
								const meta = [next, kind].filter(Boolean).join(" · ");
								const due = typeof x?.due === "string" ? x.due : "";
								const st = typeof x?.state === "string" ? x.state : "";
								return `${id}${what} | ${meta} | ${due} | ${st}`;
							})
							.join("\n")
					: String(out?.text ?? "");
				return okOut(formatted.length > 3000 ? `${formatted.slice(0, 3000)}…[truncated ${formatted.length - 3000} chars]` : formatted);
			}
			if (action === "add") return okOut(clipJson(await call("/api/ledger", { method: "POST", body: JSON.stringify({ ...fields, session: process.env.DOTZ_CONV ?? "main" }) }), 3000));
			if (action !== "edit" && action !== "done" && action !== "cancel") return errOut(`Invalid action: ${String(action)}`);
			const rawId = String(id ?? "").trim();
			if (!rawId) return errOut("id required");
			const enc = encodeURIComponent(rawId);
			if (action === "edit") {
				for (const k of ["due", "next"]) if (fields[k] === "") fields[k] = null;
				return okOut(clipJson(await call(`/api/ledger/${enc}`, { method: "PATCH", body: JSON.stringify(fields) }), 3000));
			}
			return okOut(clipJson(await call(`/api/ledger/${enc}/${action}`, { method: "POST" }), 3000));
		},
	});
	if (process.env.DOTZ_CONV === "quick") spaceTool(pi, call);
	if (slimConv) return;
	pi.registerTool({
		name: "dotz_channel",
		label: "Dotz work channel",
		exposure: "search",
		searchText: "discord channel thread work channel setup login monitor standing project create delete",
		description: "Discord channels: setup (standing needs verbatim basis+scope; never covers mail or personal data); list; clear; create; thread->th:<id>; thread_status; delete (owner only).",
		parameters: z.object({ action: z.enum(["setup", "list", "clear", "create", "delete", "thread", "thread_status"]), archive: z.boolean().optional(), status: z.enum(["working", "waiting", "done"]).optional(), channel: z.string().optional(), name: z.string().optional(), kind: z.string().optional(), text: z.string().optional(), purpose: z.string().optional(), standing: z.string().optional(), basis: z.string().optional(), scope: z.enum(["once", "task", "hours"]).optional(), hours: z.number().optional(), logins: z.array(z.object({ session_url: z.string(), expect: z.string().optional(), login_url: z.string().optional(), secret: z.string().optional(), host: z.string().optional(), profile: z.string().optional() })).optional(), monitors: z.array(z.object({ command: z.string(), every_minutes: z.number().optional(), on: z.enum(["change", "match", "fail"]).optional(), pattern: z.string().optional(), label: z.string().optional() })).optional() }),
		async execute(_id: string, p: any) {
			const ch = String(p.channel ?? "").replace(/^ch:/, "").trim();
			if (p.action === "setup") return okOut(clipJson(await call("/api/channels/setup", { method: "POST", body: JSON.stringify(p) })));
			if (p.action === "create") return okOut(clipJson(await call("/api/channels/create", { method: "POST", body: JSON.stringify({ name: p.name }) })));
			if (p.action === "thread") return okOut(clipJson(await call("/api/channels/thread", { method: "POST", body: JSON.stringify({ channel: p.channel, name: p.name, kind: p.kind, text: p.text }) })));
			if (p.action === "thread_status") return okOut(clipJson(await call("/api/channels/thread_status", { method: "POST", body: JSON.stringify({ thread: p.channel, status: p.status }) })));
			if (p.action === "list") return okOut(formatChannelsList(await call("/api/channels")));
			if (p.action === "delete") return ch ? okOut(clipJson(await call(`/api/projects/${encodeURIComponent(`ch:${ch}`)}`, { method: "DELETE", body: JSON.stringify({ archive: p.archive }) }))) : errOut("channel required");
			if (p.action === "clear") return ch ? okOut(clipJson(await call(`/api/channels/${encodeURIComponent(ch)}`, { method: "DELETE" }))) : errOut("channel required");
			return errOut(`Invalid action: ${String(p.action)}`);
		},
	});
	if (hasConfiguredPeers()) pi.registerTool({
		name: "dotz_peer",
		label: "Dotz peer",
		exposure: "search",
		searchText: "peer tailnet computer remote machine handoff fleet send",
		description: "Tailnet dotz peers: list; send {computer,text,target?}; handoff {computer,owner_words,note} (owner ask only). No secrets; never bounce [peer handoff].",
		parameters: z.object({ action: z.enum(["list", "send", "handoff"]), computer: z.string().optional(), text: z.string().optional(), owner_words: z.string().optional(), note: z.string().optional(), target: z.string().optional() }),
		async execute(_id: string, p: any) {
			if (p.action !== "list" && p.action !== "send" && p.action !== "handoff") return errOut(`Invalid action: ${String(p.action)}`);
			const originOf = (u: string): string | undefined => { try { return new URL(u).origin; } catch { return undefined; } };
			const findPeer = (list: PeerInfo[], want: string, wantOrigin?: string) =>
				list.find(c => c.name === want) ?? list.find(c => c.name.toLowerCase() === want.toLowerCase()) ?? (wantOrigin ? list.find(c => originOf(c.url) === wantOrigin) : undefined);
			try {
				let others = (await listPeers()).filter(c => !c.self);
				if (p.action === "list") return okOut(clipJson(others.map(({ name, url, online }) => ({ name, url, online }))));
				const want = String(p.computer ?? "").trim();
				const wantOrigin = originOf(want);
				let peer = findPeer(others, want, wantOrigin);
				if (!peer) {
					others = (await listPeers(true)).filter(c => !c.self);
					peer = findPeer(others, want, wantOrigin);
				}
				if (!peer) return errOut(`unknown computer "${want}"; other computers: ${others.map(c => c.name).join(", ") || "none"}`);
				const handoff = p.action === "handoff";
				const parts: string[] = handoff ? [p.owner_words, p.note] : [p.text];
				if (!parts.every(x => typeof x === "string" && x.trim())) return errOut(handoff ? "owner_words and note required" : "text required");
				const known = ["hub-token", "peer-token"].map(f => { try { return readFileSync(join(DATA, "secrets", f), "utf8").trim(); } catch { return undefined; } });
				const secret = secretIn(parts.join("\n"), known);
				if (secret) return errOut(`not sent: the text ${secret}. Leave secrets out; the other computer has its own.`);
				const body = handoff ? { action: "handoff", args: { owner_words: p.owner_words, note: p.note } } : { action: "message", args: { target: p.target ?? "chat", text: p.text } };
				const out = await call(`/api/peer/proxy?pc=${encodeURIComponent(originOf(peer.url) ?? peer.url)}&p=${encodeURIComponent("/api/peer/act")}`, { method: "POST", body: JSON.stringify(body) });
				return okOut(`sent to ${peer.name}: ${clipJson(out, 1000)}`);
			} catch (e: any) {
				return errOut(`not sent: ${e.message}`);
			}
		},
	});
	pi.registerTool({
		name: "dotz_lane",
		label: "Dotz session",
		description: "Headless lanes (>=1h or owner model+owner_message). launch {why,hours,name,title (2-4 words),cwd abs,brief<=8000c ('Done when:' command|file|url|merged),worker_model?}; list; send; handover; stop; mode; verify.",
		parameters: z.object({ action: z.enum(["launch", "list", "send", "handover", "stop", "verify", "mode"]), why: z.string().optional(), hours: z.number().optional(), owner_asked_for_lane: z.boolean().optional(), name: z.string().optional(), title: z.string().optional(), kind: z.string().optional(), home: z.string().optional(), cwd: z.string().optional(), brief: z.string().optional(), text: z.string().optional(), model: z.string().optional(), runtime: z.enum(["omo", "omp", "claude", "agy"]).optional(), owner_message: z.string().optional(), worker_model: z.string().optional(), worker_runtime: z.enum(["omo", "omp", "claude", "agy"]).optional(), est: z.number().min(0).max(100).optional(), force: z.boolean().optional(), owner_asked_for_fable: z.boolean().optional(), computer: z.string().optional(), mode: z.enum(["coding", "assistant"]).optional(), relay: z.enum(["direct", "orchestrator"]).optional() }),
		async execute(_id: string, p: any) {
			const held = laneHeld(p.action) ?? restartHeld(p.action, DATA);
			if (held) return errOut(held);
			if (p.action === "list") return okOut(formatLanesList(await call("/api/lanes")));
			const bad = validateLaneParams(p);
			if (bad) return errOut(bad);
			if (p.action === "launch") {
				return okOut(clipJson(await call("/api/lanes", { method: "POST", body: JSON.stringify({ why: p.why, hours: p.hours, owner_asked_for_lane: p.owner_asked_for_lane, session: process.env.DOTZ_CONV ?? "main", name: p.name, title: p.title, kind: p.kind, home: p.home, cwd: p.cwd, brief: p.brief, model: p.model, runtime: p.runtime, owner_message: p.owner_message, worker_model: p.worker_model, worker_runtime: p.worker_runtime, est: p.est, force: p.force, owner_asked_for_fable: p.owner_asked_for_fable, computer: p.computer, mode: p.mode, relay: p.relay }) })));
			}
			const enc = encodeURIComponent(String(p.name).trim());
			const out =
				p.action === "send" ? await call(`/api/lanes/${enc}/send`, { method: "POST", body: JSON.stringify({ text: p.text, session: process.env.DOTZ_CONV ?? "main" }) })
				: p.action === "handover" ? await call(`/api/lanes/${enc}/handover`, { method: "POST", body: JSON.stringify({ text: p.text }) })
				: p.action === "verify" ? await call(`/api/lanes/${enc}/verify`, { method: "POST", body: JSON.stringify({ text: p.text, force: p.force }) })
				: p.action === "mode" ? await call(`/api/lanes/${enc}/mode`, { method: "POST", body: JSON.stringify({ mode: p.mode }) })
				: await call(`/api/lanes/${enc}`, { method: "DELETE" });
			return okOut(clipJson(out));
		},
	});
	workerTool(pi, call);
	spaceTool(pi, call);
	networkTool(pi, call); orderTool(pi, call);
	pi.registerTool({
		name: "dotz_watch",
		label: "Dotz watch",
		exposure: "search",
		searchText: "watch monitor cron poll script alert check login session refresh approve",
		description: "0-LLM watch (Korean label; abs script; state in $DOTZ_WATCH_STATE_DIR; DOTZ_FAIL <kind>, DOTZ_ITEM <app>:<id>, DOTZ_APPROVED=1). add (script/command or login session_url); list; remove; approve.",
		parameters: z.object({ action: z.enum(["add", "list", "remove", "approve"]), timeout_seconds: z.number().optional(), retry: z.record(z.string(), z.array(z.number())).optional(), approval_minutes: z.number().optional(), once: z.boolean().optional(), name: z.string().optional(), label: z.string().optional(), command: z.string().optional(), script: z.string().optional(), every_minutes: z.number().optional(), on: z.enum(["change", "match", "fail"]).optional(), pattern: z.string().optional(), to: z.string().optional(), cwd: z.string().optional(), session_url: z.string().optional(), expect: z.string().optional(), refresh_hours: z.number().optional(), host: z.string().optional(), profile: z.string().optional(), app: z.string().optional(), project: z.string().optional(), internal: z.boolean().optional() }),
		async execute(_id: string, p: any) {
			if (p.action === "add") return okOut(clipJson(await call("/api/watches", { method: "POST", body: JSON.stringify({ ...p, session: process.env.DOTZ_CONV ?? "main" }) }), 3000));
			if (p.action === "list") return okOut(formatWatchesList(await call("/api/watches")));
			if (p.action !== "approve" && p.action !== "remove") return errOut(`Invalid action: ${String(p.action)}`);
			const name = String(p.name ?? "").trim();
			if (!name) return errOut("name required");
			const enc = encodeURIComponent(name);
			const out = p.action === "approve" ? await call(`/api/watches/${enc}/approve`, { method: "POST" }) : await call(`/api/watches/${enc}`, { method: "DELETE" });
			return okOut(clipJson(out, 3000));
		},
	});
	pi.registerTool({
		name: "dotz_schedule",
		label: "Dotz schedule",
		description: "Inbox schedules/reminders: add {name<=40c, kind owner|task|check, text, at ISO+offset|in_minutes, every_minutes>=5}; edit; list; remove.",
		parameters: z.object({ action: z.enum(["add", "edit", "list", "remove"]), name: z.string().optional(), kind: z.enum(["owner", "task", "check"]).optional(), text: z.string().optional(), at: z.string().optional(), in_minutes: z.number().optional(), every_minutes: z.number().optional(), project: z.string().optional(), id: z.string().optional() }),
		async execute(_id: string, p: any) {
			const refusal = scheduleAddRefusal(p);
			if (refusal) return errOut(refusal);
			if (p.action === "add") return okOut(clipJson(await call("/api/schedules", { method: "POST", body: JSON.stringify({ ...p, session: process.env.DOTZ_CONV ?? "main" }) }), 3000));
			if (p.action === "list") return okOut(formatSchedulesList(await call("/api/schedules")));
			if (p.action !== "edit" && p.action !== "remove") return errOut(`Invalid action: ${String(p.action)}`);
			const rawId = String(p.id ?? "").trim();
			if (!rawId) return errOut("id required");
			const enc = encodeURIComponent(rawId);
			const out = p.action === "edit"
				? await call(`/api/schedules/${enc}`, { method: "PATCH", body: JSON.stringify({ name: p.name, kind: p.kind, text: p.text, at: p.at, every_minutes: p.every_minutes }) })
				: await call(`/api/schedules/${enc}`, { method: "DELETE" });
			return okOut(clipJson(out, 3000));
		},
	});
}

// One hard step on a stronger model (hub/escalate.ts): sessions and conversations propose, the owner decides on a card.
function escalateTool(pi: any): void {
	const z = pi.zod;
	pi.registerTool({
		name: "dotz_escalate",
		label: "Dotz stronger model",
		exposure: "search",
		description: "Propose ONE hard step on stronger model (owner decision card, 1/session).",
		parameters: z.object({ step: z.string(), reason: z.string(), est: z.number() }),
		async execute(_id: string, p: any) {
			const session = process.env.DOTZ_LANE ? `lane:${process.env.DOTZ_LANE}` : (process.env.DOTZ_CONV ?? "main");
			const out = await call("/api/escalate", { method: "POST", body: JSON.stringify({ step: p.step, reason: p.reason, est: p.est, session, cwd: process.cwd() }) });
			const t = out.text !== undefined ? String(out.text) : clipJson(out, 1000);
			return okOut(t.length > 1000 && out.text !== undefined ? `${t.slice(0, 1000)}…[truncated ${t.length - 1000} chars]` : t);
		},
	});
}

// A lane hands main one request only main can do; main's answer returns to the lane as a message (hub/lane-handback.ts). Workers never get it.
function mainTool(pi: any): void {
	const z = pi.zod;
	pi.registerTool({
		name: "dotz_main",
		label: "Dotz main",
		description: `Delegate main-only work (restart/release/other PC) to ${NAME} main; call before [wait] on main.`,
		parameters: z.object({ text: z.string() }),
		async execute(_id: string, p: any) {
			const r = await call("/api/conv-sessions/main/send", { method: "POST", body: JSON.stringify({ text: p.text, from: `lane:${process.env.DOTZ_LANE}` }) }).catch(e => ({ error: e.message }));
			return r.error ? errOut(`not sent: ${r.error}`) : okOut("sent to main; its answer comes back as a message");
		},
	});
}

function laneSession(pi: any, withCompact = true): void {
	verifyTool(pi); mergeTool(pi); authTool(pi, process.env.DOTZ_LANE); escalateTool(pi); mainTool(pi);
	workerTool(pi, call); spaceTool(pi, call); networkTool(pi, call); orderTool(pi, call); recallTool(pi, DATA); shortCache(pi);
	if (withCompact) registerCompact(pi, true);
}

function terminalClient(pi: any): void {
	const z = pi.zod;
	let stream: AbortController | undefined, sessionKey = "";
	const show = (text: string) => pi.sendMessage({ customType: "dotz", content: text, display: true });
	const subscribe = async () => {
		const h = hub()!, controller = new AbortController();
		stream = controller;
		const r = await fetch(`${h.url}/api/events`, { headers: { "x-dotz-token": h.token }, signal: controller.signal });
		const reader = r.body!.getReader(), decoder = new TextDecoder();
		let buffer = "";
		void (async () => {
			try {
				for (;;) {
					const { done, value } = await reader.read();
					if (done) break;
					buffer += decoder.decode(value, { stream: true });
					for (let cut = buffer.indexOf("\n\n"); cut >= 0; cut = buffer.indexOf("\n\n")) {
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
		stream?.abort(); stream = undefined;
		await call("/api/attach", { method: "POST", body: JSON.stringify({ session: sessionKey, detach: true }) }).catch(() => undefined);
		return `${NAME}모드 꺼짐: 이 터미널은 다시 일반 omp 대화입니다. 게이트웨이와 ${NAME}는(은) 계속 동작합니다.`;
	};
	pi.on("input", async (event: any) => {
		if (!stream || event?.source !== "interactive") return;
		const text = String(event.text ?? "").trim();
		if (!text) return;
		if (OFF.test(text)) { show(await off()); return { handled: true }; }
		if (staysInTerminal(text)) return;
		await call("/api/message", { method: "POST", body: JSON.stringify({ text, channel: "terminal" }) });
		return { handled: true };
	});
	pi.on("session_shutdown", () => stream?.abort());
	pi.registerCommand("dotz", {
		description: `${NAME}모드: /dotz on|off|status`,
		handler: async (args: unknown, ctx: any) => {
			const a = String(args ?? "").trim() || "status";
			const out = a === "on" ? await on(ctx) : a === "off" ? await off() : clipJson(await call("/api/state?limit=0").catch((e: Error) => ({ error: e.message })), 1500);
			ctx.ui.notify(out, "info");
		},
	});
	pi.registerTool({
		name: "dotz_mode",
		label: "Dotz mode",
		description: `${NAME}모드 (dotz mode): action=on forwards terminal input to ${NAME} gateway; off stops; status shows gateway state.`,
		parameters: z.object({ action: z.enum(["on", "off", "status"]) }),
		async execute(_id: string, p: any, _s: unknown, _u: unknown, ctx: any) {
			if (p.action !== "on" && p.action !== "off" && p.action !== "status") return errOut(`Invalid action: ${String(p.action)}`);
			const out = p.action === "on" ? await on(ctx) : p.action === "off" ? await off() : clipJson(await call("/api/state?limit=0"), 1500);
			return okOut(`${out}\n(Reply to the user in one short sentence; do not repeat this text.)`);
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

import { blockedBy, blockedByRulesFile, dataDir, isMain } from "./guard-config.ts";
import { holdWorkOnApiKey, laneHeld } from "./apikey-hold.ts";
import { holdOnRestart, restartHeld } from "./restart-hold.ts";

export { isMain };

// OmO (senpi) gives extensions no zod and takes plain JSON Schema tool parameters: the same tool definitions are built
// with the JSON Schema builder there (schema.ts).
function compatHost(pi: any): any {
	const register = pi.registerTool.bind(pi);
	if (pi.zod) return Object.assign(Object.create(pi), { registerTool: (tool: any) => register(wrapDotzTool(tool)) });
	return Object.assign(Object.create(pi), { zod: jsonZod, registerTool: (tool: any) => register(wrapDotzTool({ ...tool, parameters: params(tool.parameters) })) });
}

/** The dotz tools of an orchestrator, conversation or lane session (by DOTZ_LANE / DOTZ_ORCHESTRATOR) for a host that runs no extension: the MCP server (mcp-server.ts) registers the same definitions; their session hooks never fire there. */
export function sessionTools(host: any): void {
	const pi = compatHost(host);
	if (process.env.DOTZ_LANE) laneSession(pi);
	else if (process.env.DOTZ_ORCHESTRATOR === "1") orchestratorTools(pi);
}

function ompSession(pi: Host): void {
	const lane = process.env.DOTZ_LANE;
	const { main, workers, gateway } = ompHosts(pi, { topLevel: true });
	keepClaudeAiConnectorsOff(); refuseInSubagents(pi, gateway); keyProvider(pi, !process.env.DOTZ_KEY_VALUE);
	installTaskCap(workers); registerCompact(main, Boolean(lane));
	const running = installGuard(main);
	if (!isSlimConv()) installHarnessTools(main);
	installOwnerValues(main);
	if (!lane) main.on("session_start", () => pi.setSessionName?.("Dotz mode"));
	holdOnRestart(pi, DATA, lane, running); enforceRules(pi); workerGuard(workers); installSubagentGuard(workers); installSubagentBrief(workers);
	if (lane) installOutputCap(pi, process.env, true);
	else { installOutputCap(main, process.env, false); installOutputCap(workers, process.env, true); }
	installCompactKept(pi);
	if (lane) laneSession(main, false);
	else { installEffortBound(main, join(DATA, "effort-bound.json")); orchestratorTools(main, false); }
	shortCache(workers, "sub");
}

export default function dotz(host: any) {
	const pi = compatHost(host);
	followAccount(pi, DATA, call);
	if (process.env.DOTZ_CROSS_WORKER) return installCrossWorkerSession(pi, { enforceRules, workerGuard, installOutputCap, installTaskCap, installCompactKept, shortCache, keepClaudeAiConnectorsOff, keyProvider });
	if (process.env.DOTZ_RUNTIME === "omp" && (process.env.DOTZ_LANE || process.env.DOTZ_ORCHESTRATOR === "1")) return ompSession(pi);
	if ((process.env.DOTZ_LANE || process.env.DOTZ_ORCHESTRATOR === "1") && process.env.OMO_SENPI_TASK_DEPTH) {
		keepClaudeAiConnectorsOff(); keyProvider(pi, true); recallTool(pi, DATA); installTaskCap(pi); installBgGuard(pi);
		if (process.env.DOTZ_NET_SESSION === "1") {
			pi.on("tool_call", (event: any) => {
				const reason = netSessionBlock(String(event?.toolName ?? ""), event?.input);
				return reason ? { block: true, reason } : undefined;
			});
		}
		enforceRules(pi); workerGuard(pi); installOutputCap(pi); installCompactKept(pi);
		return shortCache(pi, "sub");
	}
	keyProvider(pi);
	if (process.env.DOTZ_LANE || process.env.DOTZ_ORCHESTRATOR === "1") registerCompact(pi, Boolean(process.env.DOTZ_LANE));
	const running = installGuard(pi);
	const terminal = process.env.DOTZ_LANE || process.env.DOTZ_ORCHESTRATOR === "1" ? undefined : ompHosts(pi);
	if (terminal) refuseInSubagents(pi, terminal.gateway);
	if (!isSlimConv()) installHarnessTools(terminal?.main ?? pi);
	installOwnerValues(pi);
	if (process.env.DOTZ_LANE) {
		keepClaudeAiConnectorsOff(); holdOnRestart(pi, DATA, process.env.DOTZ_LANE, running); enforceRules(pi); installOutputCap(pi); installCompactKept(pi);
		return laneSession(pi, false);
	}
	pi.on("session_start", () => (process.env.DOTZ_RUNTIME === "omo" ? pi.setSessionName?.("Dotz mode") : pi.setLabel?.("Dotz mode")));
	if (process.env.DOTZ_ORCHESTRATOR === "1") {
		keepClaudeAiConnectorsOff(); holdOnRestart(pi, DATA, undefined, running); enforceRules(pi); installOutputCap(pi); installCompactKept(pi);
		installEffortBound(pi, join(DATA, "effort-bound.json")); orchestratorTools(pi, false);
	} else if (terminal) terminalClient(terminal.main);
}
