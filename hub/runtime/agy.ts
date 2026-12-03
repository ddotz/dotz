// The Antigravity CLI adapter: runs the owner's own `agy` (their Google login; dotz never reads its credentials) as one
// `agy acp` process per session and speaks the Agent Client Protocol to it: newline-delimited JSON-RPC 2.0 on stdin/stdout.
// The agent loop, its tools, subagents (invoke_subagent), workflows, skills and compaction stay inside agy; this file only
// hands it prompts and turns its session updates into AgentEvents. dotz's own tools reach it as the MCP server
// extension/mcp-server.ts, named in session/new.
//
// Coding harness (a process spawned with SpawnOpts.codingHarness): stock agy plus the payload. `--gemini-dir` points agy at a folder
// in the lane's own dotz folder instead of ~/.gemini (the login stays in the keychain; an agy that keeps it in a file of the gemini folder is signed out there, AgyProcess.notLoggedIn), so none of the owner's plugins, rules or
// skills load and agy keeps that conversation there. dotz writes two plugins into it: its deny plugin, and the payload as an agy
// plugin (hooks.json running the payload's adapters/agy hooks with dotz's bun, its standing instructions as rules/AGENTS.md, its
// skills, its agents as agy subagents). A process resuming a conversation keeps the folder that conversation was born in when that
// folder is one dotz makes, <data>/lanes/<name>/agy or <data>/runtime/agy (real paths, agy-home.ts dotzOwned); any other conversation, one from before this included,
// resumes on agy's default folder exactly as before, and dotz writes or deletes nothing in it. Every other process runs on ~/.gemini with the
// owner's own plugins (the harness-foundation plugin's guard and done gate when the owner installed it).
//
// Seen against a signed-in agy 1.5.20: `session/new` (-32000 "Authentication required" until the owner signs in) answers the
// models (ids without a provider, `gemini-4-neon-high`, also Claude ones), modes and configOptions; `_meta.antigravity.
// systemPrompt.append` reaches the model; session/set_model takes effect on the next prompt; a turn sends usage_update
// (used/size of a 1M window) and tool_call frames named by `name` (run_command, edit_file) with a hook denial as a failed
// update; session/cancel answers the prompt with stopReason "cancelled" at once; session/resume in a new process keeps the
// history and replays nothing; `/compact` as a prompt writes a CHECKPOINT step. Not seen yet: invoke_subagent frames and how a
// steered prompt's own request answers.
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { extname, join } from "node:path";
import { ownIntent, summary } from "../activity.ts";
import { parseSelector } from "../config.ts";
import { withBunOnPath, withoutPayloadEnv } from "../done-gate.ts";
import { secretPath } from "../files.ts";
import { classifyProviderError } from "../providers.ts";
import { killAgent, spawnAgent, writeQuietly } from "./agent-proc.ts";
import { EDIT_TOOLS } from "./agy-deny-hook.ts";
import { BORN_IN, fileLoginBlocked, geminiDirOf, HARNESS_PLUGIN, installHarnessPlugin, ownerGeminiDir } from "./agy-home.ts";
import { createFinalGuard } from "./agy-final-guard.ts";
import { pollSubagentTranscript, readLastCompactionSummary, readRecentExchanges, scanParentTranscript, type TrackedSubagent } from "./agy-subagents.ts";
import { makeAgyProbes } from "./agy-probes.ts";
import type { Probes } from "./claude-probes.ts";
import { agyBin, detectBinary } from "./detect.ts";
import { dotzMcp } from "./dotz-mcp.ts";
import type { ActivityRow, AgentEvent, AgentProcess, RuntimeAdapter, SendMode, SpawnOpts } from "./types.ts";

const DENY_HOOK = join(import.meta.dir, "agy-deny-hook.ts");
const pluginDir = (): string => process.env.DOTZ_AGY_PLUGIN_DIR ?? join(ownerGeminiDir(), "config", "plugins", "dotz");

// dotz's denies reach agy as its own plugin hook (agy-deny-hook.ts), the extension point agy documents; rewritten only when it
// changed, so the hook always points at this install's code after an update. agy runs it in every session and blocks a call
// whose hook fails, so outside the agy processes dotz starts (DOTZ_AGY_HOOK=1) the shell answers before bun or the file is needed.
export function installPlugin(dir = pluginDir()): void {
	const files: Record<string, unknown> = {
		"plugin.json": { name: "dotz", version: "1.0.0", description: "dotz: the owner's blocked commands and locked code folder in the agy sessions dotz starts.", author: "dotz" },
		"hooks.json": { "dotz-deny": { PreToolUse: [{ matcher: ["run_command", ...EDIT_TOOLS].join("|"), hooks: [{ type: "command", command: `[ "$DOTZ_AGY_HOOK" = 1 ] || { echo '{"decision":"allow"}'; exit 0; }; exec "${process.execPath}" "${DENY_HOOK}"`, timeout: 10 }] }] } },
	};
	mkdirSync(dir, { recursive: true });
	for (const [name, value] of Object.entries(files)) {
		const text = `${JSON.stringify(value, null, 2)}\n`;
		const file = join(dir, name);
		if (!existsSync(file) || readFileSync(file, "utf8") !== text) writeFileSync(file, text);
	}
}

export function agyLaunch(o: SpawnOpts): { cmd: string[]; env: Record<string, string | undefined>; geminiDir?: string } {
	const geminiDir = geminiDirOf(o);
	if (!geminiDir) {
		installPlugin();
		return { cmd: [agyBin(), "acp", "--dangerously-skip-permissions"], env: { ...withoutPayloadEnv(process.env), ...o.env, DOTZ_AGY_HOOK: "1", DOTZ_RUNTIME: "agy" } };
	}
	installPlugin(join(geminiDir, "config", "plugins", "dotz"));
	if (o.codingHarness) installHarnessPlugin(o.codingHarness, geminiDir);
	else rmSync(join(geminiDir, "config", "plugins", HARNESS_PLUGIN), { recursive: true, force: true });
	const env = { ...withoutPayloadEnv(process.env), ...o.env, ...(o.codingHarness ? { PATH: withBunOnPath(o.env.PATH ?? process.env.PATH) } : {}), DOTZ_AGY_HOOK: "1", DOTZ_RUNTIME: "agy" };
	return { cmd: [agyBin(), "acp", "--dangerously-skip-permissions", "--gemini-dir", geminiDir], env, geminiDir };
}

const PROTOCOL_VERSION = 1;

type Json = Record<string, any>;
type Message = { jsonrpc: "2.0"; id?: number | string; method?: string; params?: Json; result?: Json; error?: { code: number; message: string } };

// The owner's pick for every role on agy (2026-12-01); the configured models are OmO's and stay as they are.
export const AGY_DEFAULT_MODEL = "gemini-4-neon-high";
export const AGY_IMAGE_MODEL = "Nano Banana 2";
export const AGY_TOOL_HYGIENE =
	"Antigravity tool efficiency: Prefer `dotz_search` and `dotz_find` over `run_command` (`rg`/`grep`/`find`/`ls`) for code search and directory listing. `read_file` supports up to 800 lines / 46KB per call: read files <= 800 lines in a single call without narrow `StartLine`/`EndLine` slices, and avoid re-reading unchanged files within the same turn. Always bound network/stream commands (e.g. `curl --max-time`) and terminate temporary background tasks (`manage_task` Action=\"kill\") before finishing a turn; leftover non-daemon tasks prevent `agy acp` from closing the turn.";

const IMAGE_MIME: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif" };
const ALLOWED_IMAGE_MIMES = new Set(Object.values(IMAGE_MIME));
const ATTACH_LINE = /^\[attachment\]\s+(?:.+?\s+)?(?:\(([^)\s]+)\)\s+)?(\/[^\r\n]+)$/;
const MAX_PROMPT_IMAGES = 4;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_TOTAL_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_TOOL_RESULT_CHARS = 4000;

/** Builds ACP session/prompt content blocks: the text block first, plus native image blocks for attached local image files when supported. */
export function promptBlocks(text: string, allowImages: boolean): Json[] {
	const blocks: Json[] = [{ type: "text", text }];
	if (!allowImages || !text.includes("[attachment]")) return blocks;
	const seen = new Set<string>();
	let total = 0;
	for (const raw of text.split("\n")) {
		if (blocks.length - 1 >= MAX_PROMPT_IMAGES) break;
		const m = ATTACH_LINE.exec(raw.trim());
		if (!m) continue;
		const file = m[2]!.trim();
		const hinted = m[1]?.toLowerCase();
		const mimeType = hinted ? (ALLOWED_IMAGE_MIMES.has(hinted) ? hinted : undefined) : IMAGE_MIME[extname(file).toLowerCase()];
		if (!mimeType || seen.has(file) || secretPath(file)) continue;
		try {
			const st = statSync(file);
			if (!st.isFile() || !st.size || st.size > MAX_IMAGE_BYTES || total + st.size > MAX_TOTAL_IMAGE_BYTES) continue;
			blocks.push({ type: "image", data: readFileSync(file).toString("base64"), mimeType });
			seen.add(file);
			total += st.size;
		} catch (e) {
			const code = (e as NodeJS.ErrnoException)?.code;
			if (code !== "ENOENT" && code !== "EACCES" && code !== "EPERM" && code !== "EISDIR" && code !== "ENOTDIR") throw e;
		}
	}
	return blocks;
}

/** dotz selector -> agy model id: the provider prefix (`google/`, `agy/`) goes and a thinking level becomes the id's own effort
 * suffix (`gemini-4-neon:high` -> `gemini-4-neon-high`), the way agy names its models. A selector of another provider (the
 * OmO model in config.json) runs on AGY_DEFAULT_MODEL. */
export function agyModel(selector: string): string {
	const { model, thinking } = parseSelector(selector);
	const slash = model.indexOf("/");
	if (slash >= 0 && !/^(google|agy)$/.test(model.slice(0, slash))) return AGY_DEFAULT_MODEL;
	const id = model.slice(slash + 1);
	return thinking && /^(low|medium|high|xhigh|max)$/.test(thinking) && !/-(low|medium|high|xhigh|max)$/.test(id) ? `${id}-${thinking}` : id;
}

export function mcpServers(o: SpawnOpts): Json[] {
	const { command, args, env } = dotzMcp(o);
	const merged = { ...env, DOTZ_RUNTIME: "agy" };
	return [{ name: "dotz", command, args, env: Object.entries(merged).map(([name, value]) => ({ name, value })) }];
}

const STOP: Record<string, "stop" | "length" | "aborted" | "other"> = { end_turn: "stop", max_tokens: "length", cancelled: "aborted" };
const AGY_QUOTA_BANNER_RE = /^⚠\s*(?:individual\s+)?quota\s+reached\b/i;

const textOf = (content: unknown): string => {
	if (!content || typeof content !== "object") return "";
	const c = content as Json;
	if (c.type === "text") return String(c.text ?? "");
	if (c.type === "image") return `[image: ${typeof c.mimeType === "string" && c.mimeType ? c.mimeType : "image"}]`;
	if (c.type === "content") return textOf(c.content);
	return "";
};

const clipResult = (s: string): string => {
	const clean = s.replace(/data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]{128,}/gi, "[image data omitted]");
	return clean.length > MAX_TOOL_RESULT_CHARS ? `${clean.slice(0, MAX_TOOL_RESULT_CHARS)}…` : clean;
};

function toolResultText(u: Json, clip = true): string {
	const fromContent = Array.isArray(u.content) ? u.content.map(textOf).filter(Boolean).join("\n") : "";
	const raw = fromContent
		? fromContent
		: typeof u.rawOutput === "string"
		? u.rawOutput
		: u.rawOutput === undefined || u.rawOutput === null
		? ""
		: JSON.stringify(u.rawOutput, (k, v) => (k === "data" && typeof v === "string" && v.length > 256 ? `[omitted ${v.length} chars]` : v));
	return clip ? clipResult(raw) : raw.replace(/data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]{128,}/gi, "[image data omitted]");
}

function toolRow(u: Json): ActivityRow {
	const args = u.rawInput && typeof u.rawInput === "object" ? (u.rawInput as Json) : {};
	const own = typeof args.toolSummary === "string" && args.toolSummary.trim() ? args.toolSummary : undefined;
	const tool = String(u.name ?? u.kind ?? "tool");
	const imgSub = tool === "invoke_subagent" && args.TypeName === "image-generator";
	const imgFallback = imgSub ? (typeof args.Role === "string" && args.Role.trim() ? args.Role : typeof args.Prompt === "string" && args.Prompt.trim() ? args.Prompt : "이미지 생성") : undefined;
	const fallback = imgFallback ?? (typeof u.title === "string" && u.title.trim() ? u.title : undefined);
	const label = summary(args, own ?? fallback);
	return { type: "tool_call", tool, call_id: String(u.toolCallId ?? ""), intent: label, ...(ownIntent(args, own) ? { said: true } : {}), text: label ? `${tool}: ${label}` : tool, args: JSON.stringify(args, null, 2) };
}

/** session/update notifications -> events, and the turn around them; the process class owns the requests. */
export class AgyUpdates {
	busy = false;
	compacting = false;
	replaying = false;
	aborting = false;
	private text: string | undefined;
	private thought = "";
	private readonly tools = new Map<string, string>();
	private readonly toolArgs = new Map<string, Json>();
	private asyncWaitTools = 0;
	readonly subagents = new Map<string, TrackedSubagent>();
	readonly subByConv = new Map<string, string>();
	readonly claimedConvs = new Set<string>();

	hasPendingText(): boolean {
		return Boolean((this.text ?? "").trim());
	}
	hasOpenTools(): boolean {
		return this.tools.size > 0;
	}
	hasAsyncWaitTool(): boolean {
		return this.asyncWaitTools > 0;
	}

	startTurn(out: AgentEvent[], prompt?: string, refused?: boolean): void {
		if (!this.busy) {
			this.busy = true;
			this.asyncWaitTools = 0;
			if (!this.compacting) out.push({ type: "activity", row: { type: "turn_start", text: "turn started" } }, refused ? { type: "turn_start", refused: true } : { type: "turn_start" });
		}
		if (prompt !== undefined && !this.compacting) out.push({ type: "activity", row: { type: "status", text: `> ${prompt.slice(0, 400)}` } }, { type: "user", text: prompt });
	}

	private flushThought(out: AgentEvent[]): void {
		if (this.thought.trim()) out.push({ type: "activity", row: { type: "thinking", text: this.thought.trim() } });
		this.thought = "";
	}

	private flushText(out: AgentEvent[], stop: "stop" | "length" | "aborted" | "other"): void {
		const text = (this.text ?? "").trim();
		this.text = undefined;
		if (text) out.push({ type: "activity", row: { type: "text", text } });
		out.push({ type: "assistant", text, stop });
	}

	update(u: Json): AgentEvent[] {
		const out: AgentEvent[] = [{ type: "alive" }];
		if (this.replaying) return out;
		const kind = String(u.sessionUpdate ?? "");
		if (this.compacting) {
			if (kind === "usage_update") out.push({ type: "usage", tokens: typeof u.used === "number" ? u.used : undefined, window: typeof u.size === "number" ? u.size : undefined });
			return out;
		}
		if (kind !== "agent_thought_chunk") this.flushThought(out);
		switch (kind) {
			case "agent_message_chunk":
				this.text = (this.text ?? "") + textOf(u.content);
				break;
			case "agent_thought_chunk":
				this.thought += textOf(u.content);
				break;
			case "tool_call": {
				if (this.text !== undefined) this.flushText(out, "other");
				const row = toolRow(u);
				const id = row.call_id ?? "";
				const args = u.rawInput && typeof u.rawInput === "object" ? (u.rawInput as Json) : {};
				this.tools.set(id, row.tool ?? "");
				if (row.tool === "schedule" || row.tool === "run_workflow") this.asyncWaitTools++;
				if (row.tool === "manage_subagents") this.toolArgs.set(id, args);
				out.push({ type: "activity", row });
				if (row.tool === "invoke_subagent" && id) {
					const agent = typeof args.TypeName === "string" && args.TypeName ? args.TypeName : "subagent";
					const description = (typeof args.Role === "string" && args.Role ? args.Role : typeof args.Prompt === "string" ? args.Prompt : "").trim().slice(0, 120) || undefined;
					const model = typeof args.Model === "string" && args.Model && args.Model !== "inherit" ? args.Model : undefined;
					const sub: TrackedSubagent = { id, agent, description, model, status: "running" };
					this.subagents.set(id, sub);
					out.push({ type: "subagent", update: { id, agent, description, model, status: "running" } });
					out.push({ type: "workers_spawned", workers: [{ id, ...(description ? { description } : {}) }] });
				} else if (row.tool === "send_message") {
					const sid = this.subByConv.get(String(args.Recipient ?? ""));
					const sub = sid ? this.subagents.get(sid) : undefined;
					if (sub) {
						out.push({ type: "workers_steered", ids: [sub.id] });
						if (sub.status === "done") {
							sub.status = "running";
							sub.mtime = undefined;
							out.push({ type: "subagent", update: { id: sub.id, status: "running" } });
						}
					}
				}
				break;
			}
			case "tool_call_update": {
				if (u.status !== "completed" && u.status !== "failed") break;
				const id = String(u.toolCallId ?? "");
				const tool = this.tools.get(id);
				const args = this.toolArgs.get(id);
				this.tools.delete(id);
				this.toolArgs.delete(id);
				const full = toolResultText(u, false);
				const text = clipResult(full);
				out.push({ type: "activity", row: { type: "tool_result", tool, call_id: id, text, is_error: u.status === "failed" } });
				if (tool === "invoke_subagent") {
					const sub = this.subagents.get(id);
					if (sub) {
						if (u.status === "failed") {
							sub.status = "failed";
							out.push({ type: "subagent", update: { id, status: "failed" } }, { type: "workers_done", ids: [id] });
						} else {
							const convId = /"conversationId"\s*:\s*"([^"]+)"/.exec(full)?.[1];
							const uri = /"logAbsoluteUri"\s*:\s*"file:\/\/([^"]+)"/.exec(full)?.[1];
							if (convId) {
								sub.convId = convId;
								this.subByConv.set(convId, id);
								this.claimedConvs.add(convId);
							}
							if (uri) sub.transcript = decodeURIComponent(uri);
							if (sub.transcript) out.push({ type: "subagent", update: { id, status: "running", transcript: sub.transcript } });
						}
					}
				} else if (tool === "manage_subagents" && u.status === "completed") {
					const action = String(args?.Action ?? "");
					const ended: string[] = [];
					if (action === "kill_all") {
						for (const sub of this.subagents.values()) {
							if (sub.status !== "running") continue;
							sub.status = "aborted";
							ended.push(sub.id);
							out.push({ type: "subagent", update: { id: sub.id, status: "aborted" } });
						}
					} else if (action === "kill" && Array.isArray(args?.ConversationIds)) {
						for (const cid of args.ConversationIds) {
							const sid = this.subByConv.get(String(cid));
							const sub = sid ? this.subagents.get(sid) : undefined;
							if (!sub || sub.status !== "running") continue;
							sub.status = "aborted";
							ended.push(sub.id);
							out.push({ type: "subagent", update: { id: sub.id, status: "aborted" } });
						}
					} else if (action === "list") {
						const m = full.match(/\[[\s\S]*\]/);
						if (m) {
							let items: Json[] = [];
							try {
								const parsed = JSON.parse(m[0]);
								if (Array.isArray(parsed)) items = parsed;
							} catch (e) {
								if (!(e instanceof SyntaxError)) throw e;
							}
							for (const item of items) {
								const sid = this.subByConv.get(String(item?.conversationId ?? ""));
								const sub = sid ? this.subagents.get(sid) : undefined;
								if (!sub || sub.status !== "running") continue;
								const st = String(item?.state ?? "");
								if (st === "idle" || st === "stopped" || st === "killed") {
									sub.status = st === "killed" ? "aborted" : "done";
									ended.push(sub.id);
									out.push({ type: "subagent", update: { id: sub.id, status: sub.status } });
								}
							}
						}
					}
					if (ended.length) out.push({ type: "workers_done", ids: ended });
				}
				break;
			}
			case "plan": {
				const entries: Json[] = Array.isArray(u.entries) ? u.entries : [];
				const done = entries.filter(e => e.status === "completed").length;
				out.push({ type: "activity", row: { type: "status", text: `steps ${done}/${entries.length}${entries.length ? `\n${entries.map(e => `${e.status === "completed" ? "[x]" : "[ ]"} ${e.content}`).join("\n")}` : ""}` } });
				break;
			}
			case "usage_update":
				out.push({ type: "usage", tokens: typeof u.used === "number" ? u.used : undefined, window: typeof u.size === "number" ? u.size : undefined });
				break;
		}
		return out;
	}

	/** The last prompt of a turn answered: its stop reason, or the error it failed with. */
	endTurn(answer: { stopReason?: string; error?: string; tokensBefore?: number }): AgentEvent[] {
		const out: AgentEvent[] = [];
		this.flushThought(out);
		const wasCompacting = this.compacting;
		const aborted = this.aborting;
		this.busy = this.compacting = this.aborting = false;
		this.tools.clear();
		this.toolArgs.clear();
		this.asyncWaitTools = 0;
		if (wasCompacting) {
			this.text = undefined;
			out.push(answer.error ? { type: "compaction", state: "error", error: answer.error.slice(0, 300), requested: true } : { type: "compaction", state: "done", ...(answer.tokensBefore ? { tokensBefore: answer.tokensBefore } : {}) });
			return out;
		}
		const text = (this.text ?? "").trim();
		const bannerError = !answer.error && !aborted && text.length > 0 && text.length < 300 && !text.includes("\n") && AGY_QUOTA_BANNER_RE.test(text) ? text : undefined;
		const error = answer.error ?? bannerError;
		if (error && !aborted) {
			this.text = undefined;
			out.push({ type: "activity", row: { type: "error", text: error, is_error: true } });
			out.push({ type: "assistant", text: "", stop: "error", error: { text: error, kind: classifyProviderError(error), compaction: false } });
		} else {
			if (aborted) out.push({ type: "activity", row: { type: "status", text: "aborted" } });
			this.flushText(out, aborted ? "aborted" : (STOP[answer.stopReason ?? ""] ?? "other"));
		}
		out.push({ type: "activity", row: { type: "turn_end", text: "turn finished" } }, { type: "turn_end" });
		return out;
	}
}

// agy's own record of a session: one JSON step per line (USER_INPUT with the prompt inside <USER_REQUEST>, PLANNER_RESPONSE with
// the answer and tool_calls whose argument values are JSON-encoded strings, SYSTEM_MESSAGE and CHECKPOINT that are agy's own).
// That file is the session ref the hub keeps: like omp's and OmO's session file, the hub resumes a session only while its file exists.
const transcriptOf = (id: string, geminiDir = ownerGeminiDir()): string => join(geminiDir, "antigravity-cli", "brain", id, ".system_generated", "logs", "transcript.jsonl");
const sessionIdOf = (ref: string): string => /\/brain\/([^/]+)\/\.system_generated\//.exec(ref)?.[1] ?? ref;

/** The last exchanges of a saved agy session as handover text, with the files it edited. */
export function recentExchanges(ref: string, file = BORN_IN.test(ref) ? ref : transcriptOf(sessionIdOf(ref))): string | undefined {
	return /^[0-9a-f-]{36}$/.test(sessionIdOf(ref)) ? readRecentExchanges(file) : undefined;
}

/** The latest CHECKPOINT summary from a saved agy transcript, kept across rotations. */
export function lastCompactionSummary(ref: string, file = BORN_IN.test(ref) ? ref : transcriptOf(sessionIdOf(ref))): string | undefined {
	return /^[0-9a-f-]{36}$/.test(sessionIdOf(ref)) ? readLastCompactionSummary(file) : undefined;
}

type Pending = { method: string; prompt?: boolean };

class AgyProcess implements AgentProcess {
	private seq = 0;
	private readonly updates = new AgyUpdates();
	private readonly requests = new Map<number, Pending>();
	private readonly queue: AgentEvent[] = [];
	private wake: (() => void) | undefined;
	private done = false;
	private stderr = "";
	private session: string | undefined;
	private sessionError: string | undefined;
	private readonly early: { text: string; mode: SendMode }[] = [];
	private readonly followUps: string[] = [];
	private prompts = 0;
	private promptImages = false;
	private usage: { tokens?: number; window?: number } = {};
	private compactTokensBefore: number | undefined;
	private subTimer: Timer | undefined;
	private parentSubStamp: string | undefined;
	private parentReplied = new Set<string>();
	private pendingCompact = false;
	private pendingKill = false;
	private readonly finalGuard = createFinalGuard({
		transcriptFile: () => (this.session ? transcriptOf(this.session, this.geminiDir) : undefined),
		pid: () => this.pid,
		canCheck: () => !this.done && Boolean(this.session) && this.updates.busy && this.prompts > 0 && !this.updates.compacting && !this.updates.replaying && !this.updates.aborting && !this.updates.hasOpenTools() && !this.updates.hasAsyncWaitTool() && !this.awaitingAsync() && this.updates.hasPendingText(),
		syncSubagents: () => this.pollSubagents(),
		onCancel: () => {
			if (!this.session) return;
			this.push({ type: "activity", row: { type: "status", text: "agy final answer completed in transcript; cancelling lingering prompt" } });
			this.write({ method: "session/cancel", params: { sessionId: this.session } });
		},
		onForceEnd: () => {
			if (this.done || !this.updates.busy) return;
			this.prompts = 0;
			this.pendingKill = true;
			this.push({ type: "activity", row: { type: "status", text: "agy final answer completed; restarting wedged process" } }, ...this.updates.endTurn({ stopReason: "end_turn" }));
		},
	});
	readonly events: AsyncIterable<AgentEvent> = this.read();
	readonly exited: Promise<number>;

	constructor(
		private readonly proc: ReturnType<typeof spawnAgent>,
		private readonly o: SpawnOpts,
		private readonly geminiDir?: string,
	) {
		this.exited = proc.exited;
		void this.pump();
		void this.drainStderr();
		this.request("initialize", { protocolVersion: PROTOCOL_VERSION, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: "dotz", version: "0.1.0" } });
	}
	get pid(): number | undefined {
		return this.proc.pid;
	}
	private push(...events: AgentEvent[]): void {
		this.queue.push(...events);
		this.wake?.();
	}
	private async *read(): AsyncGenerator<AgentEvent> {
		for (;;) {
			while (this.queue.length) yield this.queue.shift()!;
			if (this.pendingKill) {
				this.pendingKill = false;
				this.kill();
			}
			if (this.done) return;
			this.drainNext();
			if (this.queue.length) continue;
			const { promise, resolve } = Promise.withResolvers<void>();
			this.wake = resolve;
			await promise;
			this.wake = undefined;
		}
	}
	private write(m: Json): void {
		writeQuietly(this.proc.stdin, `${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`);
	}
	private request(method: string, params: Json, prompt = false): void {
		const id = ++this.seq;
		this.requests.set(id, { method, prompt });
		this.write({ id, method, params });
	}

	private async pump(): Promise<void> {
		const decoder = new TextDecoder();
		let buffer = "";
		try {
			for await (const chunk of this.proc.stdout) {
				buffer += decoder.decode(chunk, { stream: true });
				for (let nl = buffer.indexOf("\n"); nl >= 0; nl = buffer.indexOf("\n")) {
					const line = buffer.slice(0, nl);
					buffer = buffer.slice(nl + 1);
					let m: Message;
					try {
						m = JSON.parse(line);
					} catch {
						continue; // agy's own log lines on stdout are not protocol
					}
					if (m && typeof m === "object") this.onMessage(m);
				}
			}
			const code = await this.proc.exited;
			const tail = this.stderr.trim();
			if (code !== 0 && tail) this.push({ type: "activity", row: { type: "error", text: tail.slice(-500), is_error: true } });
		} finally {
			this.finalGuard.disarm();
			clearInterval(this.subTimer);
			this.subTimer = undefined;
			this.done = true;
			this.wake?.();
		}
	}
	// An undrained stderr pipe would stall agy once its buffer fills.
	private async drainStderr(): Promise<void> {
		const decoder = new TextDecoder();
		try {
			for await (const chunk of this.proc.stderr) this.stderr = (this.stderr + decoder.decode(chunk, { stream: true })).slice(-4000);
		} catch (e) {
			if (!this.done) this.stderr = `${this.stderr}\n${e instanceof Error ? e.message : String(e)}`.slice(-4000);
		}
	}

	private onMessage(m: Message): void {
		if (m.method && m.id !== undefined) return this.answerAgent(m);
		if (m.method === "session/update") {
			const u = m.params?.update ?? {};
			const events = this.updates.update(u);
			for (const ev of events) {
				if (ev.type === "usage") this.usage = { tokens: ev.tokens ?? this.usage.tokens, window: ev.window ?? this.usage.window };
				if (ev.type === "subagent" && ev.update.status === "running") this.ensureSubTimer();
			}
			this.finalGuard.noteActivity(String(u.sessionUpdate ?? "") === "agent_message_chunk");
			return this.push(...events);
		}
		if (m.method || typeof m.id !== "number") return;
		const pending = this.requests.get(m.id);
		this.requests.delete(m.id);
		if (!pending) return;
		this.push({ type: "alive" });
		const error = m.error ? `${m.error.message} (${m.error.code})` : undefined;
		switch (pending.method) {
			case "initialize":
				if (error) return this.failSession(`agy acp did not start: ${error}`);
				return this.openSession(m.result ?? {});
			case "session/new":
			case "session/load":
			case "session/resume":
				if (error) return this.failSession(m.error?.code === -32000 ? this.notLoggedIn(error) : `agy session did not open: ${error}`);
				return this.sessionOpened(m.result ?? {});
			case "session/set_model":
				if (error) this.push({ type: "activity", row: { type: "error", text: `agy kept its model: ${error}`, is_error: true } });
				return;
		}
		if (pending.prompt && this.prompts > 0 && --this.prompts === 0) {
			const tokensBefore = this.compactTokensBefore;
			this.compactTokensBefore = undefined;
			const recovered = this.finalGuard.isRecovering();
			this.finalGuard.disarm();
			const stopReason = recovered && !this.updates.aborting && !error ? "end_turn" : m.result?.stopReason;
			this.push(...this.updates.endTurn({ stopReason, error, tokensBefore }));
		}
	}

	// Requests from agy to its client. dotz runs unattended, so a permission ask is answered by allowing it: the owner's denies are
	// PreToolUse hooks that ran before any ask. Under --dangerously-skip-permissions a hook's "ask" (harness-foundation's answer
	// when it has no verdict) runs the call without asking here (agy 1.5.20, 2026-12-01). File and terminal access stay agy's own.
	private answerAgent(m: Message): void {
		if (m.method === "session/request_permission") {
			const options: Json[] = Array.isArray(m.params?.options) ? m.params.options : [];
			const pick = options.find(o => o.kind === "allow_once") ?? options.find(o => o.kind === "allow_always") ?? options[0];
			return this.write({ id: m.id, result: { outcome: pick ? { outcome: "selected", optionId: pick.optionId } : { outcome: "cancelled" } } });
		}
		this.write({ id: m.id, error: { code: -32601, message: `dotz does not serve ${m.method}` } });
	}

	private openSession(init: Json): void {
		const caps = init.agentCapabilities ?? {};
		this.promptImages = Boolean(caps.promptCapabilities?.image);
		const append = [this.o.systemNote, AGY_TOOL_HYGIENE].filter(Boolean).join("\n\n");
		const common = { cwd: this.o.cwd, mcpServers: mcpServers(this.o) };
		const resume = this.o.resume && sessionIdOf(this.o.resume);
		if (resume && caps.sessionCapabilities?.resume) this.request("session/resume", { ...common, sessionId: resume });
		else if (resume && caps.loadSession) {
			this.updates.replaying = true;
			this.request("session/load", { ...common, sessionId: resume });
		} else this.request("session/new", { ...common, ...(append ? { _meta: { antigravity: { systemPrompt: { append } } } } : {}) });
	}

	private sessionOpened(r: Json): void {
		this.updates.replaying = false;
		this.updates.compacting = false;
		this.session = typeof r.sessionId === "string" ? r.sessionId : this.o.resume ? sessionIdOf(this.o.resume) : this.session;
		this.refreshSession();
		this.chooseModel(r.models, this.o.model);
		const queued = this.early.splice(0);
		if (queued.length > 1 && queued[0]!.mode === "prompt") {
			const merged = [queued[0]!.text];
			let i = 1;
			while (i < queued.length && queued[i]!.mode === "steer") merged.push(queued[i++]!.text);
			this.send(merged.join("\n\n"), "prompt");
			for (; i < queued.length; i++) this.send(queued[i]!.text, queued[i]!.mode);
		} else {
			for (const { text, mode } of queued) this.send(text, mode);
		}
	}

	private chooseModel(models: Json | undefined, selector: string): void {
		const want = agyModel(selector);
		const offered: string[] = Array.isArray(models?.availableModels) ? models.availableModels.map((m: Json) => String(m.modelId)) : [];
		if (!want || models?.currentModelId === want) return;
		if (offered.length && !offered.includes(want)) {
			this.push({ type: "activity", row: { type: "error", text: `agy does not offer ${want}; it runs ${models?.currentModelId ?? "its default"} (offered: ${offered.join(", ")})`, is_error: true } });
			return;
		}
		if (this.session) this.request("session/set_model", { sessionId: this.session, modelId: want });
	}

	// A gemini folder of dotz's own has no login of its own: an agy that keeps it in a file of ~/.gemini (no system keyring) is signed out there.
	private notLoggedIn(error: string): string {
		if (!this.geminiDir) return `agy is not logged in (${error}): run \`agy\` once in a terminal and sign in`;
		return `agy is not logged in in dotz's gemini folder ${this.geminiDir} (${error}): this agy keeps its login in its own gemini folder, not in the system keyring, so a coding harness folder of dotz's has none. Signing in again in ~/.gemini does not help; with lanes.harness_gate set to false in config.json, coding lanes start on ~/.gemini with your login, without the coding harness`;
	}

	private failSession(text: string): void {
		this.updates.replaying = false;
		this.updates.compacting = false;
		this.sessionError = text;
		for (const { text: t } of this.early.splice(0)) this.refuse(t);
	}

	// No session: every prompt becomes a failed turn, so the hub's retry and pause policy sees the cause.
	private refuse(prompt: string): void {
		const out: AgentEvent[] = [];
		this.updates.startTurn(out, prompt, true);
		this.push(...out, ...this.updates.endTurn({ error: this.sessionError }));
	}

	private prompt(text: string): void {
		if (this.prompts === 0) this.finalGuard.beginTurn();
		const out: AgentEvent[] = [];
		this.updates.startTurn(out, text);
		this.push(...out);
		this.prompts++;
		this.request("session/prompt", { sessionId: this.session, prompt: promptBlocks(text, this.promptImages) }, true);
	}

	// ACP: a prompt sent while a turn runs steers that turn; a follow-up waits for the turn to end.
	send(text: string, mode: SendMode): void {
		if (this.sessionError) return this.refuse(text);
		if (!this.session) return void this.early.push({ text, mode });
		if (mode === "followUp" && this.updates.busy) return void this.followUps.push(text);
		this.prompt(text);
	}
	abort(clearQueue?: boolean): void {
		if (clearQueue) {
			this.followUps.length = this.early.length = 0;
			this.pendingCompact = false;
		}
		if (!this.updates.busy || !this.session) return;
		this.finalGuard.disarm();
		this.updates.aborting = true;
		this.write({ method: "session/cancel", params: { sessionId: this.session } });
	}
	compact(): void {
		if (!this.session) return;
		if (this.updates.busy || this.prompts > 0) {
			this.pendingCompact = true;
			return;
		}
		this.compactTokensBefore = this.usage.tokens;
		this.usage = { window: this.usage.window };
		this.updates.compacting = true;
		this.prompt("/compact");
	}
	private drainNext(): void {
		if (this.done || this.pendingKill || this.updates.busy || this.prompts > 0) return;
		if (this.pendingCompact) {
			this.pendingCompact = false;
			this.compact();
			return;
		}
		const next = this.followUps.shift();
		if (next !== undefined) this.prompt(next);
	}
	refreshUsage(): void {
		if (this.usage.tokens !== undefined) this.push({ type: "usage", ...this.usage });
	}
	refreshSession(): void {
		if (this.session) this.push({ type: "session", ref: transcriptOf(this.session, this.geminiDir) });
	}
	setModel(selector: string): void {
		if (this.session) this.request("session/set_model", { sessionId: this.session, modelId: agyModel(selector) });
	}
	awaitingAsync(): boolean {
		return [...this.updates.subagents.values()].some(s => s.status === "running");
	}
	async cancelWorker(id: string): Promise<{ cancelled: boolean }> {
		const sub = this.updates.subagents.get(id);
		if (!sub || sub.status !== "running") return { cancelled: false };
		if (!sub.convId) this.syncParentSubagents();
		sub.status = "aborted";
		this.push({ type: "subagent", update: { id, status: "aborted" } }, { type: "workers_done", ids: [id] });
		if (sub.convId && this.session) {
			this.send(`[dotz gateway] Stop subagent ${sub.convId} now via manage_subagents Action="kill" ConversationIds=["${sub.convId}"].`, "steer");
		}
		return { cancelled: true };
	}
	private ensureSubTimer(): void {
		if (this.subTimer || this.done) return;
		this.subTimer = setInterval(() => this.pollSubagents(), 3000);
		this.subTimer.unref?.();
	}
	private syncParentSubagents(): Set<string> {
		if (!this.session) return this.parentReplied;
		const scanned = scanParentTranscript(transcriptOf(this.session, this.geminiDir), this.parentSubStamp);
		if (!scanned) return this.parentReplied;
		this.parentSubStamp = scanned.stamp;
		for (const id of scanned.replied) this.parentReplied.add(id);
		const unresolved = [...this.updates.subagents.values()].filter(s => s.status === "running" && !s.convId);
		for (const item of scanned.created) {
			if (this.updates.claimedConvs.has(item.convId)) continue;
			const target = unresolved.shift();
			if (!target) break;
			this.updates.claimedConvs.add(item.convId);
			target.convId = item.convId;
			this.updates.subByConv.set(item.convId, target.id);
			if (item.transcript) {
				target.transcript = item.transcript;
				this.push({ type: "subagent", update: { id: target.id, status: "running", transcript: target.transcript } });
			}
		}
		return this.parentReplied;
	}
	private pollSubagents(): void {
		const replied = this.syncParentSubagents();
		let active = 0;
		const ended: string[] = [];
		for (const s of this.updates.subagents.values()) {
			if (s.status !== "running") continue;
			const heard = Boolean(s.convId && replied.has(s.convId));
			const next = pollSubagentTranscript(s, heard);
			if (next) {
				if (next.status) s.status = next.status;
				if (next.tool !== undefined) s.tool = next.tool;
				if (next.intent !== undefined) s.intent = next.intent;
				this.push({ type: "subagent", update: { id: s.id, status: s.status, ...(s.tool ? { tool: s.tool } : {}), ...(s.intent ? { intent: s.intent } : {}) } });
				if (s.status !== "running") ended.push(s.id);
			}
			if (s.status === "running") active++;
		}
		if (ended.length) this.push({ type: "workers_done", ids: ended });
		if (!active && this.subTimer) {
			clearInterval(this.subTimer);
			this.subTimer = undefined;
		}
	}
	watchSubagents(): void {
		if ([...this.updates.subagents.values()].some(s => s.status === "running")) this.ensureSubTimer();
	}
	kill(force?: boolean): void {
		this.finalGuard.disarm();
		clearInterval(this.subTimer);
		this.subTimer = undefined;
		killAgent(this.proc, force);
	}
}

const base: RuntimeAdapter = {
	id: "agy",
	caps: { steer: "native", subagents: "live", contextNumbers: "exact", compact: "slash", sessionTranscript: true, promptCacheKeepalive: false, contextLimit: "compact", ownerHooks: true, modeInSystem: true, doneGate: "agy-plugin", imageGen: { model: AGY_IMAGE_MODEL } },
	start(o) {
		if (o.role === "lane" && !o.lane) throw new Error("a lane needs its lane options");
		const { cmd, env, geminiDir } = agyLaunch(o);
		return new AgyProcess(spawnAgent(cmd, { cwd: o.cwd, env }), o, geminiDir);
	},
	classifyError: classifyProviderError,
	runsOn: selector => `agy/${agyModel(selector)}`,
	recentExchanges,
	lastCompactionSummary,
	detect: () => detectBinary(agyBin()),
	harnessBlocked: () => fileLoginBlocked(),
};

export const agy: RuntimeAdapter & { probes: Probes } = Object.assign(base, { probes: makeAgyProbes(base) });
