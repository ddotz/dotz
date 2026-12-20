// Pieces of the orchestrator that hold no state of their own: the start prompt and the handover text, the fresh status record,
// and the read of when a session file last got an answer. hub/orchestrator.ts passes them what they need.
import { createHash } from "node:crypto";
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import { cfg, DATA_DIR, IDENTITY_FILE, log, NAME, paths, TZ } from "./config.ts";
import { SUMMARY_MAX_CHARS } from "./compact-instructions.ts";
import { newCtx } from "./context.ts";
import { yesterdayNote } from "./day-note-format.ts";
import { featurePrompt } from "./featuredirs.ts";
import { modeFile, msg, withReplyLine } from "./i18n.ts";
import type { OrchError } from "./orch-error.ts";
import { LESSONS_MAX_BYTES } from "./prompt-budget.ts";
import { quickMode, quickScope } from "./quick-chat.ts";
import { boundaryEntries, dropSection, newestLines, renderExtraMemory, renderRecentCorrections, renderState, renderUrgentLedger, sessionRules } from "./recall-parts.ts";
import type { RuntimeAdapter } from "./runtime/types.ts";
import { setupsSummary } from "./workchannels.ts";

// When the model last answered in a session file: the timestamp of its last assistant message, read from the file's tail
// (startup bookkeeping lines after it and the file's mtime say nothing about the prompt cache).
export function lastAnswerAt(file: string, tailBytes = 512 * 1024): number | undefined {
	try {
		const size = statSync(file).size;
		const start = Math.max(0, size - tailBytes);
		const buf = Buffer.alloc(size - start);
		const fd = openSync(file, "r");
		try {
			readSync(fd, buf, 0, buf.length, start);
		} finally {
			closeSync(fd);
		}
		const lines = buf.toString("utf8").split("\n");
		for (let i = lines.length - 1; i >= 0; i--) {
			if (!lines[i]!.includes('"assistant"')) continue;
			try {
				const e = JSON.parse(lines[i]!);
				if (e.type !== "message" || e.message?.role !== "assistant") continue;
				const at = Date.parse(e.timestamp);
				if (Number.isFinite(at)) return at;
			} catch {}
		}
	} catch {}
	return undefined;
}

// The static part of the contract: the owner's identity and MODE (no mail section while zele is off; cut to quickMode for the quick chat, `light`). It reads
// files and config only, no time, state or ledger, so it is the same at every spawn of a session until MODE.md, IDENTITY.md or the zele setting is edited:
// a runtime that keeps it in its system prompt (caps.modeInSystem) then reads it from the prompt cache on every turn, after a compaction and after a resume.
// A resume after such an edit writes the prompt cache anew once, as after a change of a tool text (tools sit before the system prompt in the same prefix).
export function modeContract(light = false): string {
	// The mail and calendar section is only useful while zele runs (zele.enabled defaults to on, as in zele.ts).
	const zeleOn = (cfg as { zele?: { enabled?: boolean } }).zele?.enabled !== false;
	const modeText = readFileSync(modeFile(), "utf8");
	const full = zeleOn ? modeText : dropSection(modeText, "## Mail and calendar");
	const id = cfg.identity;
	const identity = existsSync(IDENTITY_FILE) ? readFileSync(IDENTITY_FILE, "utf8").slice(0, 3000) : msg().identityFallback(id?.character ?? "", id?.tone ?? "");
	return msg().contract({ identity, mode: light ? quickMode(full) : full });
}

type PromptHashes = { contract?: string; runtime?: string };
export type PromptSync = PromptHashes & { system?: PromptHashes };
type PromptSyncPlan = { text: string; next: PromptSync };
type CompactSync = { hashes: PromptHashes; system: PromptHashes; contract: string; runtimeText: string };

const promptHash = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 16);

export const multiRuntimeNote = (light = false): string =>
	light
		? ""
		: "\n\nMulti-runtime execution: Use native subagents for same-runtime work; use `dotz_worker` only for a different model or runtime (async by default: returns id immediately and delivers results when done; `mode=\"readonly\"` for reviews/questions; `action=\"abort\"` cancels; `wait=true` only for short <=120s checks), and `dotz_lane` (with `model` and optional `runtime`) for multi-step sessions. Omit `runtime` when only a model is named so its bound runtime resolves automatically.";

const promptTarget = (o: { runtime: Pick<RuntimeAdapter, "caps" | "systemAppend">; contract: string; imageNote: string; light?: boolean; env?: Record<string, string> }) => {
	const keepsSystem = Boolean(o.runtime.caps.resumeKeepsSystem);
	const appendOpts = o.light || o.env ? { env: { ...(o.light ? { DOTZ_LIGHT: "1" } : {}), ...o.env } } : undefined;
	const runtimeText = keepsSystem ? [o.imageNote.trim(), multiRuntimeNote(Boolean(o.light)).trim(), o.runtime.systemAppend?.("orchestrator", appendOpts)?.trim()].filter(Boolean).join("\n\n") : "";
	const hashes: PromptHashes = { ...(o.contract ? { contract: promptHash(o.contract) } : {}), ...(runtimeText ? { runtime: promptHash(runtimeText) } : {}) };
	return { keepsSystem, runtimeText, hashes };
};

const missingParts = (hashes: PromptHashes, base: PromptHashes | undefined, contract: string, runtimeText: string): string[] => {
	const missing: string[] = [];
	if (hashes.runtime && base?.runtime !== hashes.runtime) missing.push(runtimeText);
	if (hashes.contract && base?.contract !== hashes.contract) missing.push(contract);
	return missing;
};

export function planPromptSync(o: { runtime: Pick<RuntimeAdapter, "caps" | "systemAppend">; contract: string; imageNote: string; resume: boolean; prior?: PromptSync; light?: boolean; env?: Record<string, string> }): { baseline?: PromptSync; pending?: PromptSyncPlan } {
	const { keepsSystem, runtimeText, hashes } = promptTarget(o);
	if (o.runtime.caps.modeInSystem && !keepsSystem) return {};
	if (!o.resume) return { baseline: keepsSystem ? { ...hashes, system: hashes } : hashes };
	const system = keepsSystem ? (o.prior?.system ?? {}) : undefined;
	const next: PromptSync = keepsSystem ? { ...hashes, system } : hashes;
	const changed = keepsSystem
		? missingParts(hashes, o.prior, o.contract, runtimeText)
		: hashes.contract && o.prior?.contract && o.prior.contract !== hashes.contract
			? [o.contract]
			: [];
	if (!changed.length) return o.prior ? {} : { baseline: next };
	return { pending: { text: msg().promptUpdated(changed.join("\n\n")), next } };
}

export function createPromptSync(save: (promptSync: PromptSync | undefined) => void) {
	let pending: PromptSyncPlan | undefined;
	let queued: PromptSyncPlan | undefined;
	let active: PromptSyncPlan | undefined;
	let baseline: PromptSync | undefined;
	let writeBaseline = false;
	let compact: CompactSync | undefined;
	return {
		plan(o: Parameters<typeof planPromptSync>[0]): void {
			const p = planPromptSync(o);
			const { keepsSystem, runtimeText, hashes } = promptTarget(o);
			pending = p.pending;
			queued = active = undefined;
			writeBaseline = !o.resume || Boolean(p.baseline);
			baseline = p.baseline;
			compact = keepsSystem ? { hashes, system: o.resume ? (o.prior?.system ?? {}) : hashes, contract: o.contract, runtimeText } : undefined;
		},
		sessionFields(): { promptSync?: PromptSync } {
			if (!writeBaseline) return {};
			writeBaseline = false;
			return { promptSync: baseline };
		},
		take(hasProc: boolean): string {
			if (!hasProc || !pending) return "";
			queued = pending;
			pending = undefined;
			return `\n\n${queued.text}`;
		},
		onTurnStart(inKeepalive: boolean): void {
			if (!inKeepalive && queued) (active = queued), (queued = undefined);
		},
		onTurnEnd(ok: boolean, inKeepalive: boolean): void {
			if (inKeepalive || !active) return;
			const done = active;
			active = undefined;
			if (ok) save(done.next);
			else pending ??= done;
		},
		onCompacted(): void {
			if (!compact) return;
			const missing = missingParts(compact.hashes, compact.system, compact.contract, compact.runtimeText);
			if (!missing.length) return;
			pending = { text: msg().promptUpdated(missing.join("\n\n")), next: { ...compact.hashes, system: compact.system } };
			queued = active = undefined;
			save({ ...compact.system, system: compact.system });
		},
		needsSystemUpgrade(): boolean {
			return Boolean(compact && missingParts(compact.hashes, compact.system, compact.contract, compact.runtimeText).length);
		},
		reset(): void {
			pending = queued = active = baseline = compact = undefined;
			writeBaseline = false;
		},
	};
}

// The first prompt. `light` is the quick chat's: the contract cut to quickMode, and neither the channel setups nor state.json (hub/quick-chat.ts).
// `modeInSystem`: identity and MODE are in the system note (modeContract), so the prompt leaves them out and says where they are.
export function recallText(scope: string, ledger = "", light = false, modeInSystem = false, conv?: string): string {
	const resolvedConv = conv ?? process.env.DOTZ_CONV ?? (light && scope === quickScope(NAME) ? "quick" : light && /\(mail:[^)\s]+\)/.test(scope) ? "mail:" : undefined);
	const scopedConv = Boolean(resolvedConv && resolvedConv !== "main");
	const scopedChannel = resolvedConv?.startsWith("ch:") ? resolvedConv : undefined;
	const slimRecipes = resolvedConv === "quick" || Boolean(resolvedConv?.startsWith("mail:"));
	const slimExtra = scopedConv && resolvedConv !== "quick";
	const stateFile = join(DATA_DIR, "state.json");
	const state = !light && !scopedConv && existsSync(stateFile) ? renderState(readFileSync(stateFile, "utf8"), stateFile) : "{}";
	const whole = (p: string) => (existsSync(p) ? readFileSync(p, "utf8") : "");
	const file = (p: string, max: number) => {
		const t = whole(p);
		return t.length > max ? `${t.slice(0, max)}\n[... cut at ${max} characters; read ${p} for the rest]` : t;
	};
	const features = featurePrompt(DATA_DIR, "orchestrator", log, undefined, { off: !light && !scopedConv, recipes: !slimRecipes, compact: light || scopedConv });
	const rulesBody = sessionRules(whole(paths.rules));
	const rules = (rulesBody.length > 12000 ? `${rulesBody.slice(0, 12000)}\n[... cut at 12000 characters; read ${paths.rules} for the rest]` : rulesBody) + (features ? `\n\n${features}` : "");
	const memory = [
		newestLines(whole(paths.owner), paths.owner),
		boundaryEntries(whole(paths.boundaries)),
		renderExtraMemory(join(DATA_DIR, "memory"), slimExtra ? { indexOnly: true } : undefined),
		renderUrgentLedger(DATA_DIR, undefined, 360, { tz: TZ }),
		renderRecentCorrections(DATA_DIR, undefined, 360, { convKey: resolvedConv, tz: TZ }),
	].filter(Boolean).join("\n\n");
	const setupsOpt = light ? {} : scopedChannel ? { setups: setupsSummary(undefined, scopedChannel) } : scopedConv ? {} : { setups: setupsSummary(), state };
	const text = withReplyLine(msg().recall({ contract: modeInSystem ? undefined : modeContract(light), rules, lessons: file(paths.lessons, LESSONS_MAX_BYTES), memory, ...setupsOpt }) + (ledger ? `\n\n${ledger}` : "") + (scope ? `\n\n${scope}` : ""));
	const note = yesterdayNote();
	return note ? `${text}\n${msg().dayNote.line(note)}` : text;
}

// The whole handover (framing, the previous session's last compaction summary, recent exchanges) is cut at this many characters, about 4K tokens:
// the summary (at most SUMMARY_MAX_CHARS, the size the compaction asks for) goes in first, the recent exchanges fill what is left, newest kept.
export const HANDOVER_MAX_CHARS = 10_000;

export function handover(runtime: RuntimeAdapter, previous: string): string {
	const exchanges = runtime.recentExchanges(previous);
	if (exchanges === undefined) return "";
	const summaryCap = Math.min(SUMMARY_MAX_CHARS, Math.floor(HANDOVER_MAX_CHARS * 0.6));
	const summary = runtime.lastCompactionSummary?.(previous)?.slice(0, summaryCap) ?? "";
	const room = HANDOVER_MAX_CHARS - msg().handover(previous, "", summary).length;
	if (exchanges.length <= room) return msg().handover(previous, exchanges, summary);
	const newest = exchanges.slice(exchanges.length - Math.max(0, room));
	const turn = newest.indexOf("\n\n");
	return msg().handover(previous, turn >= 0 ? newest.slice(turn + 2) : newest, summary);
}

/**
 * Where in the owner prompts sent to a process the one that `seen` (a user message the session recorded) carries sits; -1 when it carries none.
 * Compared trimmed: the runtime's user text is trimmed, so a prompt ending in a newline would never match and stay owed, keeping the session from parking.
 */
export const startedIndex = (unstarted: { text: string }[], seen: string): number => unstarted.findIndex(u => u.text.trim() !== "" && seen.includes(u.text.trim()));

export const newOrchState = () => ({
	status: "stopped" as "stopped" | "starting" | "idle" | "working" | "rate-limited",
	// Why a "rate-limited" pause is on: a usage limit, or a billing/auth problem only the owner can fix.
	pauseKind: "rate" as "rate" | "owner",
	// Who stopped it (the run state line says "주인님이 멈추게 했어요" for the owner's own stop, hub/runstate.ts).
	stoppedBy: "" as "" | "owner",
	stoppedAt: "",
	sessionFile: "",
	// The model the running process answers on now: the configured one, or the fallback it switched to (reset at every start).
	activeModel: "",
	startedAt: "",
	lastText: "",
	rateLimitedUntil: "",
	// The limit lifted and the held work went back in: true until a turn starts on it (the web line says so) or the session pauses again.
	resuming: false,
	restarts: [] as number[],
	// Set when the automatic retries gave up (markError); cleared by the next successful turn. The web banner reads it.
	error: undefined as OrchError | undefined,
	ctx: newCtx(),
});
