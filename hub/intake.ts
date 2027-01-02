// Inbound path of the hub: inbox text, burst coalescing (intake/flush), web sends and the queued-message sweep. Split out of main.ts.
import { BURST_GAP_MS, BURST_WAIT_MS, cfg, COALESCE_MAX_MS, DATA_DIR, DEFAULTS, log, now, TZ } from "./config.ts";
import { BoundedMap } from "./bounded.ts";
import { commandGate, limitsCard, parseCommand, refusedCard, runCommand } from "./control.ts";
import { reasonOf } from "./reply-reasons.ts";
import * as discord from "./discord.ts";
import * as livestatus from "./livestatus.ts";
import { msg } from "./i18n.ts";
import { isCorrection, recordCorrection } from "./corrections.ts";
import { coalesceFor } from "./quick-chat.ts";
import { recipeAnswer } from "./recipes.ts";
import { cardAnswerLines } from "./card-answer.ts";
import { askedText, broadcast, emit, emitDelivery, eventTarget, historyEvents, isPeerMessage, onEmit, type HubEvent } from "./events.ts";
import { allNotices, markJudging, openChoices, type ListedChoice } from "./notices.ts";
import { isCardRelevant } from "./ask-followup.ts";
import { isDoctorLook } from "./doctor-text.ts";
import { attachmentLine, attachmentLines, type Upload } from "./files.ts";
import { pickedLines, type Picked } from "./picked.ts";
import { abortLane, approvesBudget, lanes, ownerNotes, sendToLane } from "./lanes.ts";
import { accountView, readPool } from "./account-sticky.ts";
import { readAliases } from "./account-alias.ts";
import { accountAnswer, accountAsk } from "./accounts-api.ts";
import { orch, type Orchestrator } from "./orchestrator.ts";
import { convs } from "./convsessions.ts";
import { digest } from "./convdigest.ts";
import { handRulesAnswer, legacyAnswer } from "./migrations.ts";
import { errorAnswer } from "./orch-error.ts";
import { drain, restore } from "./queue.ts";
import { anthropicUsage, quota } from "./providers.ts";
import { activeModelForQuota, isAnthropicProvider, parseModelTarget } from "./usage-primary.ts";
import { callModel, lookupModel, withTurnLanguage } from "./outlang.ts";
import { MAIL_TURN_MARK } from "./systemdeny.ts";
import { channelContext, listSetups } from "./workchannels.ts";
import { updateNow } from "./update-now.ts";
import { askFollowup, deliver, deliverConvergeAlert, awaiting, convOfTarget, lastOwner, refOf, newMid, laneFailed, out, expectReply, rateLimitNotice, setOwnerTurnHook, turnSource } from "./outbound.ts";
import { mailTarget, type MailRecord } from "./mail.ts";
import { cardLine, ownerIntent, ownerPick } from "./reply-chat.ts";
import { AGENT_AUTHOR } from "./agent-author.ts";
import { useReplies } from "./reply-actions.ts";
import { memoryNote, settingsTarget } from "./app-settings.ts";
import { appEntries } from "./integrations.ts";
import { instanceOf } from "./reply-model.ts";
import { settingsNote } from "./settings-turn.ts";
import { watchAsked } from "./watch-recheck.ts";
import { pluginThread } from "./plugins.ts";
import { cancelAuth, pendingWaits } from "./auth.ts";
import { authHolds, bareText, cancelReply, waitNotice, type WaitDeps } from "./auth-wait.ts";
import { ownerWantsUltrathink } from "./ultrathink.ts";
import { directRelay } from "./direct-relay.ts";
import { boundedMap } from "./bounded.ts";
import { buildProactiveContext, migrateProactiveStamp } from "./proactive-recall.ts";
import { recordNaturalPreference } from "./preference-graph.ts";
import { enqueueAmbientConversation, type StagedOwnerTurn } from "./ambient-intake.ts";
import { ledger } from "./ledger.ts";
import type { ConvergeContextMessage } from "./spaces-converge.ts";
import { MAIN } from "./session-key.ts";

export { ownerWantsUltrathink };

// Chat is the hub over every work channel: each chat turn carries a short directory so the orchestrator can route the
// work into the channel it belongs to (or split a growing thread of work into a new one). The list goes once per turn: a message
// that joins a running turn whose prompt already carries the same list leaves it out (~800 chars a copy).
const sentWorkDir = new Map<string, string>();
const sentChanCtx = new Map<string, string>();

function sessionStampInfo(target: string): { stamp?: string; booting: boolean } {
	const c = convs.forTarget(target);
	const sf = c?.o.orch.sessionFile;
	const pending = `pending:${convs.keyOf(target)}`;
	if (sf) {
		const stamp = `${sf}|${c.o.orch.ctx?.compaction?.at ?? ""}`;
		if (sentWorkDir.has(pending)) {
			if (!sentWorkDir.has(stamp)) sentWorkDir.set(stamp, sentWorkDir.get(pending)!);
			sentWorkDir.delete(pending);
		}
		const prefix = `${pending}|`;
		for (const [k, v] of [...sentChanCtx.entries()]) {
			if (!k.startsWith(prefix)) continue;
			const nextKey = `${stamp}${k.slice(pending.length)}`;
			if (!sentChanCtx.has(nextKey)) sentChanCtx.set(nextKey, v);
			sentChanCtx.delete(k);
		}
		migrateProactiveStamp(pending, stamp);
		return { stamp, booting: false };
	}
	const realHost = typeof c?.o.orch.sessionFile === "string" || typeof convs.forTarget(MAIN)?.o.orch.sessionFile === "string";
	if (!realHost) return { stamp: undefined, booting: false };
	return { stamp: pending, booting: true };
}

function workDirectory(target: string): string {
	const setups = new Map(listSetups().map(s => [s.channel, s.purpose]));
	const list = msg().workChannels(Object.entries(discord.channels.work).sort((a, b) => a[0].localeCompare(b[0])).slice(0, 20).map(([id, name]) => `#${name} ch:${id}${setups.has(id) ? ` (${setups.get(id)!.slice(0, 60)})` : ""}`));
	const c = convs.forTarget(target);
	if (c?.o.orch.status === "working" && c.queue.current()?.text.includes(list)) return "";
	const { stamp, booting } = sessionStampInfo(target);
	if (stamp) {
		if (!booting && sentWorkDir.get(stamp) === list) return "";
		if (sentWorkDir.size > 32) sentWorkDir.clear();
		sentWorkDir.set(stamp, list);
	}
	return list;
}

function deltaChannelContext(target: string, chId: string): string {
	const ctx = channelContext(chId);
	if (!ctx) return "";
	const { stamp, booting } = sessionStampInfo(target);
	if (!stamp) return ctx;
	const key = `${stamp}|${chId}`;
	if (!booting && sentChanCtx.get(key) === ctx) return "";
	if (sentChanCtx.size > 64) sentChanCtx.clear();
	sentChanCtx.set(key, ctx);
	return ctx;
}

export function inboxText(e: Record<string, any>): string {
	return withTurnLanguage(inboxBody(e));
}

// A decision answer says which question it answers: the chosen option per block and the start of the asking message (its
// `reply_to` is that message's ts), so the answer holds up when it is sent from another conversation than the one that asked.
/** `hash`: on a draft's card, the approvalHash of the version the card showed (a CLI's draftVerdict sends only on that version). */
export type Pick = { q: string; n: number; label: string; note?: string; hash?: string };
const QUOTE_MAX = 200;

// A web message sent as a reply (swipe or the reply button on a message): `id` is the quoted message's stable id (an owner message's
// mid, or an assistant message's ts), `author` and `content` have the shape of a Discord reply (event.reply), so inboxBody prints
// the same replyingTo line and the model reads the quoted message as the context of the new one. An empty author is the owner.
export type Reply = { id: string; author: string; content: string };
const REPLY_MAX = 300; // same cut as a Discord reply (discord.ts referenced_message)
export function parseReply(raw: unknown, login: string): Reply | undefined {
	const r = raw as Record<string, unknown> | null;
	const content = typeof r?.content === "string" ? r.content.trim().slice(0, REPLY_MAX) : "";
	if (!content) return undefined;
	const author = typeof r?.author === "string" ? r.author.trim().slice(0, 60) : "";
	return { id: typeof r?.id === "string" ? r.id.slice(0, 40) : "", author: author || login, content };
}
export const replyLine = (r: Reply): string => msg().replyingTo(r.author, r.content);
function decisionLines(p: Record<string, any>): string[] {
	const m = msg();
	const out: string[] = [];
	if (Array.isArray(p.picks) && p.picks.length) out.push(m.decisionAnswer(p.picks));
	const own = cardAnswerLines(p);
	if (own.length) return [...out, ...own];
	const asked = typeof p.reply_to === "string" && (p.picks?.length || p.decision) ? askedText(p.reply_to) : undefined;
	if (asked) {
		const flat = asked.replace(/^\s*\[[^\]\n]{1,10}\][ \t]*/, "").replace(/\s+/g, " ").trim();
		out.push(m.decisionAsked(flat.length > QUOTE_MAX ? `${flat.slice(0, QUOTE_MAX - 1)}…` : flat));
	}
	return out;
}

// The owner's message holds no answer by itself when it lands in a conversation with open choice questions: the bot is told which, judges whether the message answers one, and closes it at once with `resolves` or a closing `<resolves>` line. An explicit button/card pick already settles its own card and never triggers follow-up judging against sibling cards.
const openQuestionLines = (listed: ListedChoice[]): string[] => (listed.length ? [msg().openQuestions(listed.map(q => q.title))] : []);
const isButtonPick = (p: Record<string, unknown>): boolean => Boolean(p.decision || (Array.isArray(p.picks) && p.picks.length));
const askedIn = (e: HubEvent): ListedChoice[] => (e.kind === "message" && !isPeerMessage(e) && !(Array.isArray(e.parts) ? e.parts : [e]).every((p: Record<string, unknown>) => isDoctorLook(String(p.text ?? "")) || isButtonPick(p)) ? openChoices(eventTarget(e) ?? "main") : []);

// Only owner messages in main chat (web / chat / dm / terminal / main) consume main's direct lane reports;
// project channels, mail threads, quick chat, alert/worklog, settings and lanes never steal main's context.
const isMainOwnerChannel = (e: Record<string, any>): boolean => {
	const ch = typeof e.channel === "string" ? e.channel : "";
	if (!ch || ch.startsWith("ch:") || ch.startsWith("th:") || ch.startsWith("mail:") || ch.startsWith("lane:") || ch.startsWith("settings:")) return false;
	return eventTarget(e as HubEvent) === MAIN && !isPeerMessage(e as HubEvent);
};

function missionContextFor(target: string, text: string, project?: string): string {
	const { stamp } = sessionStampInfo(target);
	return buildProactiveContext({
		text,
		project,
		dataDir: DATA_DIR,
		convKey: convs.keyOf(target),
		sessionStamp: stamp,
		tz: TZ,
		includePreferences: false,
		includeMail: false,
		includeStatic: false,
		includeRecall: false,
		includeSpaces: true,
		includeMissions: true,
		maxChars: 550,
	});
}

function inboxBody(e: Record<string, any>): string {
	const m = msg();
	if (e.kind === "lane_report") return `${m.inboxLaneReport(e.lane)}\n${e.text}`;
	if (e.kind === "watch") {
		const ch = e.channels?.[0];
		const target = typeof e.channel === "string" && e.channel ? e.channel : ch ? `ch:${ch}` : MAIN;
		if (e.wakeOnly) return [m.inboxWatchOnce(e.watch, e.reason, ch), e.text, ch ? deltaChannelContext(target, ch) : ""].filter(Boolean).join("\n");
		if (!ch) return [m.inboxWatchNoChannel(e.watch, e.reason), e.text].filter(Boolean).join("\n");
		return [m.inboxWatch(e.watch, e.reason, ch), e.text, deltaChannelContext(target, ch)].filter(Boolean).join("\n");
	}
	if (e.kind === "mail") {
		const target = e.thread ? `th:${e.thread}` : e.channel;
		const project = typeof e.parent === "string" && e.parent.startsWith("ch:") ? e.parent : undefined;
		const home = project ? deltaChannelContext(target, project.slice(3)) : "";
		return [MAIL_TURN_MARK, m.inboxMail(target), e.text, home].filter(Boolean).join("\n");
	}
	if (e.kind === "schedule" && e.quiet) return `${m.inboxCheck(e.ids, e.channel)}\n${e.text}`;
	if (e.kind === "schedule") {
		const target = typeof e.channel === "string" && e.channel ? e.channel : MAIN;
		const project = target.startsWith("ch:") ? target : undefined;
		const missionCtx = missionContextFor(target, String(e.text ?? ""), project);
		return [m.inboxSchedule(e.id, e.every, e.channel), e.text, missionCtx].filter(Boolean).join("\n");
	}
	const where = e.thread_name ? m.inboxThread(e.thread_name, e.parent_name) : e.channel_name ? ` #${e.channel_name}` : "";
	const lines = [`[dotz inbox] ${e.channel}${where}${e.message_id ?? e.mid ? ` msg=${e.message_id ?? e.mid}` : ""} from ${e.author ?? "owner"}`];
	if (e.first) lines.push(m.inboxFirst(e.channel_name));
	const parts: Record<string, any>[] = e.parts ?? [e];
	if (parts.length > 1) lines.push(m.inboxBurst(parts.length));
	for (const p of parts) {
		if (p.reply) lines.push(m.replyingTo(p.reply.author, p.reply.content));
		for (const a of p.attachments ?? []) lines.push(attachmentLine(a, a.url));
		lines.push(p.text);
		if (p.elements?.length) lines.push(pickedLines(p.elements));
		if (p.refs?.length) lines.push(...p.refs);
		lines.push(...decisionLines(p));
	}
	lines.push(...openQuestionLines(askedIn(e as HubEvent)));
	if (isMainOwnerChannel(e)) {
		const reports = directRelay.consumeForPrompt();
		if (reports) lines.push(reports);
	}
	if (e.plugin_note) lines.push(e.plugin_note);
	const home = e.parent?.startsWith("ch:") ? e.parent : e.channel;
	if (!isPeerMessage(e as HubEvent) && e.mode !== "steer" && !parts.every(p => isButtonPick(p) || p.mode === "steer")) {
		const ownerText = parts.map(p => String(p.text ?? "")).join(" ").trim();
		const { stamp, booting } = sessionStampInfo(e.channel);
		const proactive = buildProactiveContext({
			text: ownerText,
			project: home?.startsWith("ch:") ? home : typeof e.channel_name === "string" ? e.channel_name : undefined,
			dataDir: DATA_DIR,
			convKey: convs.keyOf(e.channel),
			sessionStamp: stamp,
			skipStaticBootstrap: booting,
			tz: TZ,
		});
		if (proactive) lines.push(proactive);
	}
	const ctx = home?.startsWith("ch:") ? deltaChannelContext(e.channel, home.slice(3)) : "";
	if (ctx) lines.push(ctx);
	if (["chat", "dm", "web", "web:alert", "web:worklog", "worklog", "alert", "brief"].includes(e.channel)) {
		const dir = workDirectory(e.channel);
		if (dir) lines.push(dir);
	}
	return lines.join("\n");
}

// Owners often send one thought as several short messages. Messages from the same channel that arrive within
// COALESCE_MS of each other (at most COALESCE_MAX_MS after the first) become one turn, the way the earlier secretary's inbox monitor
// batched lines that arrived together. Mid-burst the wait is BURST_WAIT_MS (config.ts): a lone message keeps the short one.
const COALESCE_CONFIGURED = cfg.gateway?.coalesce_ms !== undefined;
const COALESCE_MS = Number(cfg.gateway?.coalesce_ms ?? DEFAULTS.coalesce_ms);
onEmit(e => { if (isCorrection(e)) setImmediate(() => { try { recordCorrection(e); } catch (err) { log(`correction record failed: ${(err as Error).message}`); } }); });

function recentContextMessages(target: string, exclude: readonly Record<string, any>[]): ConvergeContextMessage[] {
	const skipRefs = new Set<string>();
	for (const e of exclude) {
		const ref = refOf(e);
		if (ref) skipRefs.add(ref);
		if (typeof e.ts === "string" && e.ts) skipRefs.add(e.ts);
	}
	const outCtx: ConvergeContextMessage[] = [];
	for (const ev of historyEvents(target, 16)) {
		if (ev.kind !== "message" && ev.kind !== "lane_message" && ev.kind !== "out") continue;
		if (ev.kind === "out" && ev.update_key) continue;
		const text = typeof ev.text === "string" ? ev.text.trim() : "";
		if (!text) continue;
		const evRef = refOf(ev);
		if ((evRef && skipRefs.has(evRef)) || (typeof ev.ts === "string" && skipRefs.has(ev.ts))) continue;
		outCtx.push({
			role: ev.kind === "out" ? "assistant" : "owner",
			...(typeof ev.author === "string" && ev.author ? { from: ev.author } : {}),
			text: text.slice(0, 240),
			...(typeof ev.ts === "string" ? { at: ev.ts } : {}),
		});
	}
	return outCtx.slice(-5);
}

export type OwnerAmbientStageEntry = StagedOwnerTurn & {
	promptText: string;
	armed: boolean;
	steered?: boolean;
	deferred?: boolean;
	waitingRewrite?: boolean;
};

export function createOwnerAmbientStager() {
	const byConv = new Map<string, OwnerAmbientStageEntry[]>();
	const matchesStrictPrompt = (e: OwnerAmbientStageEntry, promptText: string): boolean =>
		promptText === e.promptText || (e.promptText.length > 0 && promptText.includes(e.promptText));
	const matchesKey = (e: OwnerAmbientStageEntry, promptText: string): boolean => {
		const raw = e.key.replace(/^owner:/, "").trim();
		return raw.length >= 4 && (promptText.includes(e.key) || promptText.includes(`msg=${raw}`));
	};
	const matchesBareText = (e: OwnerAmbientStageEntry, promptText: string): boolean => {
		const trimmed = e.text.trim();
		return trimmed.length >= 4 && promptText.includes(trimmed);
	};
	const matchesPrompt = (e: OwnerAmbientStageEntry, promptText?: string): boolean =>
		promptText !== undefined && (matchesStrictPrompt(e, promptText) || matchesKey(e, promptText) || matchesBareText(e, promptText));
	const stage = (convKey: string, turn: StagedOwnerTurn & { promptText: string; steered?: boolean }): void => {
		const key = String(convKey ?? "").trim();
		if (!key) return;
		const list = byConv.get(key) ?? [];
		if (turn.steered) {
			const activeSameTarget = [...list].reverse().find(e => e.armed && e.target === turn.target);
			if (activeSameTarget) {
				activeSameTarget.key = turn.key || activeSameTarget.key;
				activeSameTarget.at = turn.at || activeSameTarget.at;
				activeSameTarget.text = activeSameTarget.text && turn.text ? `${activeSameTarget.text}\n${turn.text}` : turn.text || activeSameTarget.text;
				if (turn.contextMessages.length) activeSameTarget.contextMessages = [...turn.contextMessages];
				return;
			}
		}
		if (!byConv.has(key) && byConv.size >= 32) {
			const oldest = byConv.keys().next().value;
			if (oldest !== undefined) byConv.delete(oldest);
		}
		if (list.length >= 16) list.shift();
		list.push({ ...turn, contextMessages: [...turn.contextMessages], armed: Boolean(turn.steered) });
		byConv.set(key, list);
	};
	const onTurnStart = (convKey: string, promptText?: string): void => {
		const key = String(convKey ?? "").trim();
		const list = key ? byConv.get(key) : undefined;
		if (!list?.length || !promptText) return;
		if (list.some(e => e.armed && (matchesStrictPrompt(e, promptText) || matchesKey(e, promptText)))) return;
		const unarmed = list.filter(e => !e.armed);
		const match =
			unarmed.find(e => e.promptText === promptText)
			?? unarmed.find(e => e.promptText.length > 0 && promptText.includes(e.promptText))
			?? unarmed.find(e => matchesKey(e, promptText))
			?? unarmed.find(e => matchesBareText(e, promptText));
		if (match) {
			match.armed = true;
			match.startedAtMs = Date.now();
		}
	};
	const onTurnEnd = (convKey: string, promptText?: string, meta?: { deferredTargets?: string[]; rewritePending?: boolean }): StagedOwnerTurn[] => {
		const key = String(convKey ?? "").trim();
		const list = key ? byConv.get(key) : undefined;
		if (!list?.length) return [];
		if (meta?.rewritePending) {
			for (const e of list) {
				if (e.armed && (matchesPrompt(e, promptText) || e.steered)) e.waitingRewrite = true;
			}
			return [];
		}
		const deferredTargets = new Set(meta?.deferredTargets ?? []);
		const ready: StagedOwnerTurn[] = [];
		const keep: OwnerAmbientStageEntry[] = [];
		for (const e of list) {
			if (!e.armed) {
				keep.push(e);
			} else if (e.waitingRewrite) {
				ready.push(e);
			} else if (e.deferred) {
				if (!deferredTargets.has(e.target)) ready.push(e);
				else keep.push(e);
			} else if (matchesPrompt(e, promptText) || e.steered) {
				if (deferredTargets.has(e.target)) {
					e.deferred = true;
					keep.push(e);
				} else {
					ready.push(e);
				}
			} else {
				keep.push(e);
			}
		}
		if (keep.length) byConv.set(key, keep);
		else byConv.delete(key);
		return ready;
	};
	const clearTarget = (convKey: string, target: string): void => {
		const key = String(convKey ?? "").trim();
		const list = key ? byConv.get(key) : undefined;
		if (!list?.length) return;
		const keep = list.filter(e => e.target !== target);
		if (keep.length) byConv.set(key, keep);
		else byConv.delete(key);
	};
	return { stage, onTurnStart, onTurnEnd, clearTarget };
}

const ownerAmbientStager = createOwnerAmbientStager();

function stageOwnerBurstForAmbient(target: string, events: readonly Record<string, any>[], promptText: string, steered: boolean): void {
	if (process.env.NODE_ENV === "test" || process.env.DOTZ_TEST_NO_DEPS === "1") return;
	const eligible = events.filter(e => (e.kind === "message" || e.kind === "lane_message") && !isPeerMessage(e as HubEvent) && e.author !== AGENT_AUTHOR && !isButtonPick(e));
	if (!eligible.length) return;
	const burstText = eligible.map(e => String(e.text ?? "").trim()).filter(Boolean).join("\n").trim();
	if (burstText.length < 6 || /^\s*[/!]\S/.test(burstText)) return;
	for (const ev of eligible) {
		const evText = String(ev.text ?? "").trim();
		if (evText.length < 4 || /^\s*[/!]\S/.test(evText)) continue;
		try { recordNaturalPreference(DATA_DIR, evText, "오너 대화", { skipTone: isCorrection(ev as HubEvent) }); } catch (err) { log(`natural preference record failed: ${(err as Error).message}`); }
	}
	const lastEv = eligible[eligible.length - 1]!;
	const key = `owner:${String(refOf(lastEv) ?? lastEv.ts ?? Date.now())}`;
	ownerAmbientStager.stage(convs.keyOf(target), {
		key,
		target,
		from: String(lastEv.author ?? "owner"),
		text: burstText,
		at: String(lastEv.ts ?? now()),
		startedAtMs: Date.now(),
		contextMessages: recentContextMessages(target, eligible),
		promptText,
		steered,
	});
}

function flushStagedOwnerAmbient(staged: StagedOwnerTurn): void {
	if (process.env.NODE_ENV === "test" || process.env.DOTZ_TEST_NO_DEPS === "1") return;
	const guardWindowMs = Math.max(20_000, Date.now() - staged.startedAtMs + 5_000);
	void enqueueAmbientConversation({
		dataDir: DATA_DIR,
		signal: {
			kind: "message",
			key: staged.key,
			from: staged.from,
			text: staged.text,
			at: staged.at,
			trust: "owner",
			speaker: "owner",
			contextMessages: staged.contextMessages,
		},
		broadcast,
		onAlert: deliverConvergeAlert,
		onLedgerAdded: item => void out("alert", `[할 일 자동 등록] ${item.what}${item.due ? ` (${item.due})` : ""}`, undefined, { source: "gateway", nk: "alert" }).catch(err => log(`owner ledger alert failed: ${err}`)),
		ledgerItems: () => ledger.list(),
		addLedgerItem: item => ledger.add(item),
		callModel: (system, prompt, o) => callModel(system, prompt, { model: lookupModel(), ...(o ?? {}) }),
		runRegexPreferences: false,
		agentGuardWindowMs: guardWindowMs,
		log: msgText => log(`owner chat: ${msgText}`),
	});
}

setOwnerTurnHook((phase, convKey, promptText, meta) => {
	if (phase === "start") ownerAmbientStager.onTurnStart(convKey, promptText);
	else for (const item of ownerAmbientStager.onTurnEnd(convKey, promptText, meta)) flushStagedOwnerAmbient(item);
});
type Burst = { events: Record<string, any>[]; replyTo?: string; first: number; timer?: ReturnType<typeof setTimeout>; cardsRead?: true };
export const bursts = new Map<string, Burst>();

const ambientGen = boundedMap<string, number>(200), laneInterrupts = new Map<string, () => void>(), lastAsked = boundedMap<string, number>(500);
function deferAmbientStaging(target: string, events: readonly Record<string, any>[], promptText: string, steered: boolean): void {
	if (process.env.NODE_ENV === "test" || process.env.DOTZ_TEST_NO_DEPS === "1") return;
	const snapshot = [...events], gen = ambientGen.get(target) ?? 0;
	setImmediate(() => {
		if ((ambientGen.get(target) ?? 0) !== gen) return;
		stageOwnerBurstForAmbient(target, snapshot, promptText, steered);
		const curPrompt = convs.forTarget(target)?.queue.current()?.text;
		if (curPrompt && (curPrompt === promptText || curPrompt.includes(promptText))) ownerAmbientStager.onTurnStart(convs.keyOf(target), curPrompt);
	});
}
function hasActiveAwaiting(target: string): boolean {
	const list = awaiting.get(target);
	if (!list?.length) return false;
	const deferred = convs.forTarget(target)?.queue.deferredOpen() ?? [];
	const deferredIds = deferred.length ? new Set(deferred.filter(d => d.target === target && d.replyTo).map(d => d.replyTo!)) : undefined;
	return deferredIds?.size ? list.some(w => !deferredIds.has(w.by ?? w.ref) && !deferredIds.has(w.ref)) : true;
}
const quietMs = (target: string, gathering: number, last: number | undefined, source?: string): number =>
	COALESCE_MS && (gathering > 1 || (last !== undefined && Date.now() - last <= BURST_GAP_MS && hasActiveAwaiting(target))) ? Math.max(COALESCE_MS, BURST_WAIT_MS) : !COALESCE_CONFIGURED && source === "web" && gathering === 1 ? 0 : coalesceFor(target, COALESCE_MS);

export function intake(event: Record<string, any>, target: string, replyTo?: string): void {
	let b = bursts.get(target);
	if (!b) {
		discord.typing(target);
		b = { events: [], first: Date.now() };
		bursts.set(target, b);
	}
	clearTimeout(b.timer);
	const ref = replyTo || undefined;
	b.events.push(event);
	b.replyTo = ref ?? b.replyTo;
	if (ref) lastOwner.set(target, ref);
	const prev = lastAsked.get(target);
	lastAsked.set(target, Date.now());
	if (isButtonPick(event) || event.mode === "steer" || event.mode === "interrupt") {
		flush(target);
		return;
	}
	const quiet = quietMs(target, b.events.length, prev, typeof event.source === "string" ? event.source : undefined);
	b.timer = setTimeout(() => flush(target), Math.max(0, Math.min(quiet, b.first + COALESCE_MAX_MS - Date.now())));
}

export const UPDATE_RECEIPT = "📨 받았어요. 업데이트를 적용하고 다시 켜지면 바로 전달할게요.";
function heldForUpdate(target: string, refs: string[], replyTo?: string): void {
	for (const ref of refs) emitDelivery(target, ref, "update");
	const local = /^(web|terminal|mail:|settings:)/.test(target);
	if (!local && discord.status.enabled) void discord.progress(target, "progress", UPDATE_RECEIPT, replyTo).catch(e => log(`update hold receipt failed: ${e}`));
}

/** The owner's 중단 of `target`: what was sent there and not yet delivered (a burst still gathering, the web queue) is dropped. */
export function dropPending(target: string): number {
	const b = bursts.get(target);
	if (b) {
		clearTimeout(b.timer);
		bursts.delete(target);
	}
	if (target.startsWith("lane:")) laneInterrupts.get(target.slice(5))?.();
	ambientGen.set(target, (ambientGen.get(target) ?? 0) + 1);
	askFollowup.forget(target);
	ownerAmbientStager.clearTarget(convs.keyOf(target), target);
	const n = (b?.events.length ?? 0) + drain(target).length;
	if (n) log(`${n} message(s) for ${target} not delivered: the owner cancelled`);
	return n;
}
convs.everyInstance(c => c.o.onOwnerCancel(target => void dropPending(target)));

// A session waiting on dotz_auth gets owner messages only after the wait: the gateway answers them meanwhile (hub/auth-wait.ts).
const authWait: WaitDeps = {
	pending: pendingWaits,
	sessionOf: target => convs.keyOf(target),
	busy: target => convs.forTarget(target)?.o.orch.status === "working",
	cancel: cancelAuth,
	post: (to, text, replyTo) => void out(to, text, replyTo, { source: "gateway", nk: "gateway-note" }).catch(e => log(`auth wait reply to ${to} failed: ${e}`)),
};
// Every surface hands intake the owner's messages only (discord.ts OWNER, each messenger's allow list), as deliver's owner: true below says.
// The owner's own typed words ask for a deeper turn (hub/ultrathink.ts): judged on each message's raw text, never the wrapped prompt, a quote or an attachment.
const deepOf = (events: Record<string, any>[]): { deep?: true } => (events.some(e => !e.picks?.length && !e.decision && ownerWantsUltrathink(String(e.text ?? ""))) ? { deep: true } : {});
const quotedIdsOf = (events: readonly { reply?: { id?: unknown } }[]): string[] => [...new Set(events.flatMap(e => (typeof e.reply?.id === "string" && e.reply.id ? [e.reply.id] : [])))];
const inboundOf = (target: string, events: Record<string, any>[], replyTo?: string) => ({ target, text: bareText(events), owner: true, replyTo });
/** The web's queue keeps a message from intake until the turn ends, which this wait holds off: it goes through intake instead. */
export const authHeld = (target: string): boolean => authHolds(target, authWait);

// The card's own option typed out (hub/reply-chat.ts ownerIntent) about an open reply card of this conversation, acted on through the one reply flow
// with no model turn; one gateway line says what happened. A pick on a card being revised is refused there (409 revising) and told.
async function cardChatAnswer(target: string, b: Burst): Promise<void> {
	const replies = useReplies()!, head = b.events[0]!;
	// Only a card already up when he wrote it: one the queue showed while the message waited here is not the one he answered.
	const written = String(head.written ?? head.ts), cards = replies.open(convOfTarget(target)).filter(c => !c.asked || c.asked <= written);
	// A quote names its card by the post's ts (web) or a Discord message id; a quote of anything else is about no card.
	const said = (head.reply as { id?: unknown } | undefined)?.id;
	const quoted = typeof said === "string" && said ? (cards.find(c => c.asked === said || c.posts?.includes(said))?.ref ?? said) : undefined;
	const intent = ownerIntent({ text: String(head.text ?? "") }, { cards, ...(quoted ? { quoted } : {}) });
	if (!intent) {
		// An ordinary turn after all: back into the burst (a message typed meanwhile joins it) and flushed again.
		const later = bursts.get(target);
		if (later) { later.events.unshift(...b.events); later.cardsRead = true; return; }
		bursts.set(target, { ...b, cardsRead: true });
		return flush(target);
	}
	// Typed on Discord, it answers the card as that message shows it; typed on the web, as the card was drawn (hub/reply-actions.ts act).
	const seen = head.source === "discord" ? { hash: cards.find(c => c.ref === intent.ref)?.discord ?? "" } : {};
	const r = await replies.act(intent.act === "revise" ? { ref: intent.ref, action: "revise", change: intent.change } : { ref: intent.ref, action: intent.act, ...(intent.act === "send" && intent.asIs ? { asIs: true } : {}), ...(intent.act === "send" ? seen : {}) }, { surface: "chat" }).catch(e => ({ body: { ok: false as const, error: (e as Error).message } }));
	const line = r.body.ok ? cardLine(intent.act, r.body.item, Date.now(), cards.find(c => c.ref === intent.ref)) : `답장 카드에 반영하지 못했어요: ${(r.body as { error?: string }).error ?? "알 수 없는 이유"}`;
	await out(target, line, b.replyTo, { source: "gateway", nk: "gateway-note" }).catch(e => log(`card chat reply failed: ${e}`));
}

export function flush(target: string): void {
	const b = bursts.get(target);
	if (!b) return;
	bursts.delete(target);
	const head = b.events[0];
	const inbound = inboundOf(target, b.events, b.replyTo);
	if (cancelReply(inbound, authWait)) return;
	// The session that answers this conversation (main with conversation sessions off); one not started yet has no error.
	const session = convs.forTarget(target)?.o;
	// A card's own option typed out ("1) 보내기") about the conversation's open reply card: run by code, no model turn. Every other word reaches the model,
	// which reads it from the conversation (the reply intent design); a pick that names no card comes back here once, marked, as an ordinary turn.
	// A button's or messenger number's answer carries the same words but already answered its own card: read here again, it approved the next one (2026-12-24).
	if (!b.cardsRead && b.events.length === 1 && !isButtonPick(head) && !head.attachments?.length && head.author !== AGENT_AUTHOR && useReplies() && ownerPick(String(head.text ?? "")))
		return void cardChatAnswer(target, b);
	const errAnswer = session?.orch.error && b.events.length === 1 ? errorAnswer(String(head.text ?? "")) : undefined;
	if (errAnswer) return void answerOrchError(target, errAnswer, session!, b.replyTo);
	const legacy = b.events.length === 1 ? (legacyAnswer(DATA_DIR, String(head.text ?? "")) ?? handRulesAnswer(DATA_DIR, String(head.text ?? ""))) : undefined;
	if (legacy) return void out(target, legacy, b.replyTo, { source: "gateway", nk: "gateway-note" }).catch(e => log(`legacy import reply failed: ${e}`));
	if (b.events.length === 1 && LIMITS_ASK.test(String(head.text)) && !head.attachments?.length) return void limitsAnswer(target, b.replyTo);
	const ask = b.events.length === 1 && !head.attachments?.length ? accountAsk(String(head.text ?? ""), readPool()?.names ?? [], readAliases()) : undefined;
	if (ask) return void accountChatAnswer(target, ask, b.replyTo);
	const recipe = b.events.length === 1 && !head.attachments?.length ? recipeAnswer(String(head.text ?? "")) : undefined;
	if (recipe) return void out(target, recipe, b.replyTo, { source: "gateway", nk: "gateway-note" }).catch(e => log(`recipe reply failed: ${e}`));
	rateLimitNotice(target, b.replyTo);
	const merged = b.events.length > 1 ? { ...head, message_id: refOf(b.events.at(-1)!), parts: b.events } : head;
	const was = convs.stateOf(target);
	digest.note(convs.keyOf(target), "owner", b.events.map(e => String(e.text ?? "")).join(" / "));
	// After a tap on the update bar: kept for the restart, acknowledged on the message (and in a Discord channel's progress line).
	const heldRefs = b.events.flatMap(e => refOf(e) ?? []), quoted = quotedIdsOf(b.events);
	const promptText = inboxText(merged);
	if (updateNow()?.hold(promptText, { target, replyTo: b.replyTo, ...(quoted.length ? { quoted } : {}), owner: true }, heldRefs)) return heldForUpdate(target, heldRefs, b.replyTo);
	waitNotice(inbound, authWait);
	const steered = deliver(promptText, { target, replyTo: b.replyTo, refs: heldRefs, ...(quoted.length ? { quoted } : {}), owner: true, ...deepOf(b.events) });
	askFollowup.asked(target, { key: convs.keyOf(target), refs: [...heldRefs, ...(b.replyTo ? [b.replyTo] : [])], listed: askedIn(merged as HubEvent), said: { ts: String(b.events.at(-1)!.ts), text: b.events.map(e => String(e.text ?? "")).join(" ") } });
	const status = convs.forTarget(target)?.o.orch.status;
	const how = steered ? "steered" : status === "rate-limited" ? "held" : convs.forTarget(target)?.o.orch.ctx.compaction.state === "compacting" ? "compacting" : status === "working" ? "queued" : was === "parked" ? "resumed" : "received";
	expectReply(target);
	const refs = b.events.flatMap(e => refOf(e) ?? []);
	for (const ref of refs) emitDelivery(target, ref, how);
	if (refs.length) awaiting.set(target, [...(awaiting.get(target) ?? []), ...refs.map(ref => ({ ref, by: b.replyTo }))]);
	if (b.events.some(e => e.source === "web") && target.startsWith("ch:")) livestatus.begin(target, turnSource(target), true);
	deferAmbientStaging(target, b.events, promptText, steered);
}

// Slash/bang commands (/model, /restart, ...) are answered by the gateway itself, never by the orchestrator.
export async function answerCommand(target: string, text: string, replyTo?: string, agent = false): Promise<void> {
	const gate = commandGate(text, target, agent, undefined);
	const card = "denied" in gate ? refusedCard(reasonOf("owner_only").text) : await runCommand(text, target, gate.by);
	await out(target, card.text, replyTo, { source: "gateway", nk: "gateway-note", card }).catch(e => log(`command reply to ${target} failed: ${e}`));
}

// The owner's answer to the orchestrator-error ask (orch-error.ts): handled here because the orchestrator cannot read it.
// Restart is the same call as `/restart orchestrator`; waiting leaves the one automatic resume to the health probe.
async function answerOrchError(target: string, answer: "restart" | "wait", session: Orchestrator, replyTo?: string): Promise<void> {
	if (answer === "restart") session.resumeNow("owner's 다시 시작 on the error card");
	else if (session.orch.error) session.orch.error.waiting = true;
	const text = answer === "restart" ? "오케스트레이터만 다시 시작하고 답하지 못한 요청을 다시 처리해요." : "연결이 돌아오면 한 번 자동으로 다시 시도해요.";
	await out(target, text, replyTo, { source: "gateway", nk: "orch-error" }).catch(e => log(`orchestrator error reply failed: ${e}`));
}

// "한도" is answered by the gateway without waking the orchestrator, from the account the orchestrator really runs on
// (hub/usage-account.ts: OmO's pinned/pool account under OmO, omp's login otherwise), named in the answer.
const LIMITS_ASK = /^\s*(한도|사용량|limits?)\s*[?？]?\s*$/i;
async function limitsAnswer(target: string, replyTo?: string): Promise<void> {
	const model = activeModelForQuota();
	const activeProv = model ? parseModelTarget(model).provider : "";
	if (!activeProv || isAnthropicProvider(activeProv)) {
		const r = await anthropicUsage("orchestrator").catch(() => undefined);
		const last = accountView(1).switches[0];
		const card = limitsCard(r, last);
		await out(target, card.text, replyTo, { source: "gateway", nk: "gateway-note", card }).catch(e => log(`limits reply failed: ${e}`));
		return;
	}
	const q = await quota().catch(e => { log(`limits quota read failed: ${e}`); return undefined; });
	const t = msg().cmd;
	const clock = (ms: number) => new Date(ms).toLocaleString(msg().harness.locale, { timeZone: TZ, month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
	const prov = q?.primary?.provider;
	const matched = prov ? (q?.providers ?? []).filter(p => p.provider === prov) : [];
	const unavail = prov ? (q?.unavailable ?? []).find(u => u.provider === prov) : undefined;
	const facts = matched.flatMap(p => p.limits.map(l => ({
		label: t.windows[l.id] ?? l.label,
		value: [l.remaining === null ? t.none : t.left(l.unit === "percent" || l.limit === 100 ? `${Math.round(l.remaining)}%` : `${l.remaining}`), l.resets_at ? t.resets(clock(l.resets_at)) : ""].filter(Boolean).join(" · "),
	})));
	const note = !q ? t.readFailed : !facts.length ? (unavail?.reason ?? t.noQuota) : undefined;
	const text = [`**${t.quotaTitle}**`, ...facts.map(f => `${f.label}: ${f.value}`), ...(note ? [note] : [])].join("\n");
	const card = { title: t.quotaTitle, ...(note ? { tone: "warn" as const, note } : {}), facts, text };
	await out(target, card.text, replyTo, { source: "gateway", nk: "gateway-note", card }).catch(e => log(`limits reply failed: ${e}`));
}

// "계정 바꿔줘", "회사 계정으로", "지금 무슨 계정이야?": answered here too (hub/accounts-api.ts accountAsk), never by the orchestrator.
async function accountChatAnswer(target: string, ask: Parameters<typeof accountAnswer>[0], replyTo?: string): Promise<void> {
	const text = await accountAnswer(ask).catch(e => (e as Error).message);
	await out(target, text, replyTo, { source: "gateway", nk: "gateway-note" }).catch(e => log(`account reply failed: ${e}`));
}

// Sends one web message the way the composer's modes mean it. "default" (no mode): the main assistant takes it as the next
// message, a working lane gets it steered in; "steer": into the running turn, gathered with what follows it, or at once with
// `sendNow` (the queue's 지금 보내기); "interrupt": abort, then new prompt.
// `files` are uploads (files.ts): the chat shows them as chips, the agent gets one [attachment] line per file with its path.
// `project` (projectchat.ts) sends to a project's orchestrator: the message arrives as one in that work channel would.
// `mail` (hub/mail.ts): the message reaches the orchestrator as one in that mail's Discord thread does (main.ts onOwner), plugin
// thread hook included; a mail with no thread the hub knows answers in its web conversation `mail:<key>`.
type WebSend = { source?: string; settings?: string; lane?: string; project?: { target: string; name: string }; mail?: MailRecord; channel: "web" | "terminal"; conv?: "alert" | "worklog" | "quick"; text: string; mode: "default" | "steer" | "interrupt"; sendNow?: boolean; login: string; cid?: string; files?: Upload[]; replyTo?: string; reply?: Reply; quoted?: boolean; decision?: string; picks?: Pick[]; elements?: Picked[]; refs?: string[]; via?: string };
export async function sendWeb(s: WebSend): Promise<void> {
	const mid = newMid();
	// replyTo: the asking message of a decision answer; decision: its notice, which that answer settles alone (notices.ts ownerReplied).
	const extra = { mid, ...(s.cid ? { cid: s.cid } : {}), ...(s.via ? { via: s.via } : {}), ...(s.mode === "default" ? {} : { mode: s.mode }), ...(s.files?.length ? { files: s.files } : {}), ...(s.replyTo ? { reply_to: s.replyTo } : {}), ...(s.reply ? { reply: s.reply } : {}), ...(s.quoted ? { quoted: true } : {}), ...(s.decision ? { decision: s.decision } : {}), ...(s.picks?.length ? { picks: s.picks } : {}), ...(s.elements?.length ? { elements: s.elements } : {}), ...(s.refs?.length ? { refs: s.refs } : {}) };
	if (s.lane) {
		const name = s.lane, channel = `lane:${name}`;
		const heard = { ts: now(), kind: "lane_message", source: s.source ?? "web", author: s.login, lane: name, text: s.text, ...extra };
		if (!s.decision) emit("inbox", heard);
		const deliverToLane = () => {
			const byOwner = s.login !== AGENT_AUTHOR;
			if (byOwner && approvesBudget(name, s.text)) sendToLane(name, "/budget-ok");
			const listed = isButtonPick(s) ? [] : openChoices(channel).filter(q => q.id !== s.decision);
			const judged = byOwner ? listed.filter(q => isCardRelevant(s.text, q, allNotices().find(n => n.id === q.id)?.decision?.options.map(o => o.label) ?? [])) : [];
			const how = sendToLane(name, [`${byOwner ? "[owner via web]" : "[agent via web]"} ${s.text}`, ...(s.picks?.length || s.decision ? decisionLines({ picks: s.picks, reply_to: s.replyTo, decision: s.decision }) : []), ...openQuestionLines(listed), s.reply ? replyLine(s.reply) : "", s.files?.length ? attachmentLines(s.files) : "", s.elements?.length ? pickedLines(s.elements) : "", ...(s.refs ?? [])].filter(Boolean).join("\n"), mid, false, ownerWantsUltrathink(s.text));
			if (s.decision) emit("inbox", heard);
			else if (byOwner && judged.length) markJudging(judged, { ts: heard.ts, text: s.text });
			emitDelivery(channel, mid, how);
			livestatus.begin(channel, channel, true);
		};
		if (s.mode === "interrupt" && lanes.get(name)?.status === "working") {
			laneInterrupts.get(name)?.();
			abortLane(name);
			if (lanes.get(name)?.status === "working") {
				let cancelled = false, tries = 0, timer: ReturnType<typeof setTimeout> | undefined;
				const stop = () => { cancelled = true; clearTimeout(timer); if (laneInterrupts.get(name) === stop) laneInterrupts.delete(name); };
				laneInterrupts.set(name, stop);
				emitDelivery(channel, mid, "queued");
				const step = () => {
					if (cancelled) return;
					if (lanes.get(name)?.status === "working" && ++tries < 250) { timer = setTimeout(step, 40); timer.unref?.(); return; }
					stop();
					try { deliverToLane(); } catch (error) { laneFailed(channel, name, mid, error); }
				};
				timer = setTimeout(step, 40); timer.unref?.();
				return;
			}
		}
		try { deliverToLane(); } catch (error) { throw laneFailed(channel, name, mid, error); }
		return;
	}
	// conv: asked in the web's 알림 / 작업 기록 conversation; the answer comes back as target "web:<conv>" into the same one.
	const thread = s.mail?.thread && (discord.channels.threads[s.mail.thread] || discord.status.enabled) ? s.mail.thread : undefined;
	const to = s.settings ? settingsTarget(s.settings) : s.mail ? (thread ? `th:${thread}` : mailTarget(s.mail.key)) : (s.project?.target ?? (s.conv ? `web:${s.conv}` : s.channel));
	const hook = thread ? pluginThread({ thread, text: s.text }) : undefined;
	const info = thread ? discord.threadInfo(thread) : undefined;
	// A web-only mail has no thread: its turn names the conversation (the mail note carries the subject), not a thread.
	const where = s.mail ? { conv: mailTarget(s.mail.key), ...(thread ? { thread_name: s.mail.subject, ...(info ? { parent: info.parentTarget } : {}), parent_name: hook?.parentName ?? info?.parentName ?? msg().channelNames.mail } : {}) } : s.project ? { channel_name: s.project.name } : {};
	const event = { ts: now(), kind: "message", source: s.source ?? s.channel, channel: to, ...where, author: s.login, text: s.text, ...extra, ...(s.files?.length ? { attachments: s.files.map(f => ({ name: f.name, type: f.type, url: f.path, ...(f.label ? { label: f.label } : {}) })) } : {}) };
	emit("inbox", event);
	if (s.settings) watchAsked(to, s.settings);
	const mem = s.mail && !hook?.note ? memoryNote(DATA_DIR, instanceOf(appEntries(DATA_DIR), "mail", `mail:${s.mail.key}`)) : "";
	const note = s.settings ? settingsNote(s.settings, to) : s.mail ? (hook?.note ?? `${msg().mailNote(s.mail.source, s.mail.id, s.mail.subject)}${mem ? `\n${mem}` : ""}`) : undefined;
	const turn = note ? { ...event, plugin_note: note } : event;
	// The session that answers `to` (main with conversation sessions off): steer and interrupt act on its turn only.
	const session = convs.forTarget(to)?.o;
	if (parseCommand(event.text)) void answerCommand(to, event.text, undefined, s.login === AGENT_AUTHOR);
	else if (s.mode === "steer" && s.sendNow && session?.orch.status === "working" && !updateNow()?.holding()) {
		// Through the prompt queue, which steers it in as a note now: raw inbox text admitted mid-turn read as a new prompt
		// and unpaired the running turn, so its answer went nowhere (2026-10-20 19:43 KST, the 19:36 and 19:38 web messages).
		// The dotz_auth wait is met here as well as in flush.
		const inbound = inboundOf(to, [turn], mid);
		if (cancelReply(inbound, authWait)) return;
		waitNotice(inbound, authWait);
		const quoted = quotedIdsOf([turn]);
		const promptText = inboxText(turn);
		const steered = deliver(promptText, { target: to, replyTo: mid, ...(quoted.length ? { quoted } : {}), owner: true, ...deepOf([turn]) });
		askFollowup.asked(to, { key: convs.keyOf(to), refs: [mid], listed: askedIn(turn), said: { ts: event.ts, text: s.text } });
		expectReply(to);
		emitDelivery(to, mid, steered ? "steered" : "queued");
		awaiting.set(to, [...(awaiting.get(to) ?? []), { ref: mid, by: mid }]);
		lastOwner.set(to, mid);
		deferAmbientStaging(to, [turn], promptText, steered);
	} else {
		if (s.mode === "interrupt" && session?.orch.status === "working") {
			askFollowup.forget(to);
			session.abort();
		}
		intake(turn, to, mid);
	}
}

// Web messages queued while their target works (see queue.ts) go out when that target is idle again: oldest first, as
// one message delivered immediately without re-entering the coalesce timer (main: merged into one burst and flushed; lane: one prompt).
export const QUEUE_SWEEP_MS = 5000;
const queueFailed = new BoundedMap<string, string>(256, { lru: true });
export function flushQueue(target: string): void {
	const lane = target.startsWith("lane:") ? target.slice(5) : undefined;
	const status = lane ? lanes.get(lane)?.status : orch.status;
	if (lane && !lanes.has(lane)) {
		const gone = drain(target);
		void out("web", `세션 ${lane}이(가) 없어서 대기 중이던 메시지 ${gone.length}개를 전달하지 못했어요:\n${gone.map(i => i.text).join("\n---\n")}`, undefined, { source: "gateway", nk: "undelivered" }).catch(e => log(`undelivered lane queue notice failed: ${e}`));
		return;
	}
	if (status !== "idle" && status !== (lane ? "exited" : "stopped")) return;
	const items = drain(target);
	if (!items.length) return;
	try {
		if (lane) {
			const byOwner = items.every(i => i.author !== AGENT_AUTHOR);
			for (const i of items) if (i.author !== AGENT_AUTHOR && approvesBudget(lane, i.text)) sendToLane(lane, "/budget-ok");
			const how = sendToLane(lane, `${byOwner ? "[owner via web]" : "[agent via web]"} ${items.map(i => i.text).join("\n\n")}`, items[0].id, false, items.some(i => ownerWantsUltrathink(i.text)));
			for (const i of items.slice(1)) ownerNotes.asked(lane, i.id);
			// The messages waited for the session's turn to end and went in as one: "queued" unless the stopped session had to be resumed.
			for (const i of items) {
				emit("inbox", { ts: now(), kind: "lane_message", source: "web", author: i.author ?? "local", lane, text: i.text, mid: i.id, ...(i.cid ? { cid: i.cid } : {}) });
				emitDelivery(target, i.id, how === "received" ? "queued" : how);
			}
			livestatus.begin(target, target, true);
		} else {
			let b = bursts.get("web");
			if (!b) {
				b = { events: [], first: Date.now() };
				bursts.set("web", b);
			}
			clearTimeout(b.timer);
			for (const i of items) {
				const event = { ts: now(), kind: "message", source: "web", channel: "web", author: i.author ?? "local", text: i.text, mid: i.id, ...(i.cid ? { cid: i.cid } : {}) };
				emit("inbox", event);
				b.events.push({ ...event, written: i.ts });
				b.replyTo = i.id;
				lastOwner.set("web", i.id);
			}
			lastAsked.set("web", Date.now());
			flush("web");
		}
		queueFailed.delete(target);
	} catch (error) {
		const reason = (error as Error).message;
		// Said once in the session's chat; the messages stay queued and are tried again.
		if (queueFailed.get(target) !== reason) {
			queueFailed.set(target, reason);
			log(`queued web messages for ${target} not sent: ${reason}`);
			if (lane) laneFailed(target, lane, undefined, error);
		}
		restore(items);
	}
}
