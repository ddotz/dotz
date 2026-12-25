// The orchestrator's prompt queue. Every delivered prompt remembers where its answer goes; prompts are matched back by
// their text as omp starts them (FIFO, so identical texts still pair in order). Unanswered prompts are kept on disk
// (the earlier secretary's `last_handled`: a message counts as handled when it is answered, not when it arrives), so a restart mid-turn
// replays them on boot.
//
// An owner message that arrives while the orchestrator is mid-turn is steered into that turn instead of waiting
// behind it (owner 2026-10-17: "순차적으로 처리하던데 ... 바로 답변이 안오는데"): the orchestrator answers it with dotz_send
// and carries on. If the turn ends before it was answered, it is delivered again as a normal prompt. A message that
// was answered with a reply_to (dotz_send or the turn's auto answer) is never delivered again, not at turn end and not
// by the restart replay.
//
// The answer goes out only when it is ready (owner 2026-10-20: "답변은 준비되고 해야해. 먼저하면 안됨"): a dotz_send to the
// channel the running turn answers, sent before that turn's final answer, is held (holdEarly) and posted together with
// the final answer, ahead of it. Only a full answer to a message steered in mid-turn goes out at once; progress is the one
// edited progress message (update_key), never a new text.
//
// An answer is never dropped for want of a pairing (owner 2026-10-20: three finished answers to web messages never arrived).
// OmO consumes a queued message inside the running agent run and starts runs of its own (a finished task worker wakes the
// session, also right after a gateway restart), so a user frame that matches no delivered prompt, or a run that started
// without one, is normal there: an unmatched user frame leaves the unanswered prompt in place, a prompt that finished is
// released when the orchestrator goes idle (a later run is a new one), and an answer with no prompt goes only by a label: the request
// a provider error stopped, the link of the worker that woke the run, or the target that same woken run already delivered to. Everything
// else goes to deps.home (the session's own primary target, "web" for main) with no reply id; the recency of another conversation's
// messages never picks a conversation, and a real answer is never dropped.
//
// Work another session handed over (`from`) is never posted: its final answer, and a woken worker's answer to it, go to deps.handBack.
//
// A turn that hands code work to a background task worker ends with exactly `[later]` (MODE Routing; owner 2026-10-21: a long inline turn kept every next message waiting a median 238 s): its prompt stays open (deferred) with nothing sent,
// and the answer of the run the worker's result wakes (no prompt of ours) goes to that worker's request. The word is read by meaning (tone.ts laterParts): words around it reach the owner as a note that settles nothing, and the prompt stays open.
//
// A worker is linked to its request when it is spawned (WorkLink, kept on disk next to pending.json): every worker a turn spawned
// gets its own receipt line, and the answer of the run its result woke goes to exactly that request, whatever order workers finish
// in. A follow-up that a turn passed to a worker (task_send) and deferred joins that worker's link (`also`): the answer replies to the
// oldest request of the worker and closes the others. A worker spawned by a run with no request stays linked to no message. A wake counts only for the run it woke: a result read inside a prompted turn,
// or left over when a run ended, stays out of the next run's pairing (2026-11-04 13:22 UTC: one such wake moved every later answer
// one request back), and its request is asked again once. a run no
// worker woke closes no request, and an answer no label explains is posted at home with no reply link.

import { boundedSet } from "./bounded.ts";
import { createBurst, sameConv } from "./promptburst.ts";
import { isSilent, isWaitFiller, laterParts, parseTone, stripLater } from "./tone.ts";
import { ASK_ITEM } from "./lanerelay.ts";
import { parseDecisions } from "./choices.ts";
import { closeHanded, closeIdless, hushedAnswer, isLoud, waitedOn, waitsOnRunning } from "./handed.ts";
import { createAskAgain } from "./prompts-ask.ts";
import { NEAR_CHARS, NEAR_MIN, head, MAX_PROMPTS, MAX_ANSWERED, REPLAY_MAX_AGE_MS, ORPHAN_MAX_AGE_MS, MAX_RECENT, RESEND_MS, remember, DEFER_MAX_AGE_MS, DEFER_BLOCKS_RESTART_MS, MAX_TURNS, TURN_SLACK_MS, CANCEL_NOTE_MS, LINK_MAX_AGE_MS, MAX_LINKS, REPORT_NOTE_CHARS, labels, rejoin, dispatchOf, settledKey, linkKey, matchesPrompt, findResultFor, pickNextResult, resolveSendReplyTo, type Prompt, type OwnerMessage, type Pending, type WorkLink, type OpenRequest, type WorkRow, type Reply, type PromptDeps, type Woke, type Turn, type RunLabel } from "./prompts-model.ts";
export type { Prompt, OwnerMessage, Pending, WorkLink, OpenRequest, WorkRow, Reply, PromptDeps } from "./prompts-model.ts";

/**
 * A final answer with a word of the user's 금지 낱말 목록 is held back and its request gets one more prompt: the note, through the queue
 * every prompt takes (a steer would reach the runtime after the run decided to end, in a run of its own or in the next unrelated turn).
 * The note's prompt keeps the target and reply id and carries the held text as `fallback`, so the turn it starts either posts the
 * rewrite or, if it writes nothing, the held text once. A rewrite turn is not checked again. True when the answer was held.
 */
function holdForRewrite(deps: PromptDeps, prompts: Prompt[], deliver: (text: string, reply: Reply) => boolean, p: Prompt, text: string, replyTo: string | undefined, refs: string[] | undefined, askOnly = false): boolean {
	const note = p.target && !p.fallback && !p.from && (!p.quiet || isLoud(text)) && !p.cancelled && !deps.keepalive?.() && !isSilent(text) ? deps.review?.(text, p.target, askOnly) : undefined;
	if (!note) return false;
	deps.log(`the answer to ${p.target} was held for a rewrite`);
	deliver(note, { target: p.target!, replyTo, refs, ...(p.quoted?.length ? { quoted: p.quoted } : {}), fallback: text, ...(p.run ? { run: p.run } : {}) });
	Object.assign(prompts.at(-1)!, { sent: p.sent, held: p.held });
	p.held = undefined;
	return true;
}

/** A rewrite turn that wrote nothing (or only the no-op word) leaves the held answer as its answer. */
/** A turn's final text read by meaning: a short waiting filler (tone.ts isWaitFiller) is a bare `[later]`, so it reaches nobody and the request waits for the real result. */
function turnEnd(deps: PromptDeps, text: string): { later: boolean; text: string } {
	const parts = laterParts(text);
	if (parts.later || !isWaitFiller(parts.text)) return parts;
	deps.log(`a waiting line at a turn's end was read as [later], not posted: ${parts.text.slice(0, 80)}`);
	return { later: true, text: "" };
}
const rewriteText = (p: Prompt, said: string, later: boolean): string => (p.fallback && !later && (!said.trim() || isSilent(said)) ? p.fallback : said);
const postedRun = (run: RunLabel | undefined) => (run?.ids.length === 1 ? { run: run.ids[0], sk: run.sk } : {});
/** The silent-wait check gave up on `d` (hub/waitcheck.ts): it is closed, and a session that handed it over, still waiting, is told once. */
function closeDropped(deps: PromptDeps, d: Prompt): void {
	d.done = true;
	if (!d.from || !deps.handBack) return;
	deps.log(`the request handed over by ${d.from} was dropped unanswered; ${d.from} is told`);
	deps.handBack(d.from, `The request you handed over was closed without an answer: the reminders brought none. Hand it over again if it still matters.\n\n${d.text.slice(0, REPORT_NOTE_CHARS)}`, d.replyTo);
}
/** A bare [later] is refused once, as a bare [ask] is (askRefused), when it waits on nothing: no worker of its conversation runs and none started or was messaged since the turn began (`from`). */
const waitsOnNothing = (p: Prompt, seen: { work: readonly WorkRow[]; spawned: readonly number[]; from: number }): boolean => !p.told?.length && !seen.spawned.some(at => at >= seen.from) && !seen.work.some(w => w.startedAt >= seen.from || ((w.status === "running" || w.status === "stalled") && (!w.target || sameConv(w.target, p.target!))));
const LATER_REFUSED = "[gateway check] Your last answer was a bare [later], but no background worker of this conversation is running and this turn started none, so nothing would ever answer this request. Do the work now and answer it, or start the worker and then end with [later]; if it cannot be done, say why.";

export function createPrompts(deps: PromptDeps) {
	const prompts: Prompt[] = [];
	let current: Prompt | undefined;
	// Insertion order doubles as age: the oldest id goes first when the set is full.
	const answered = new Set<string>(deps.answered ?? []);
	// Owner messages and dotz_send texts of the last half hour: who an answer without a prompt goes to, and what it may not repeat.
	const owners: OwnerMessage[] = (deps.recent?.() ?? []).slice(-MAX_RECENT);
	const recentSent: { target: string; text: string; at: number; orphan?: boolean }[] = [];
	// Prompts whose turn ended with [later], oldest first, until a later run answers them.
	const deferred: Prompt[] = [];
	// Deferral receipts already announced, one per (conversation, worker id); the key with an empty id is the plain note sent while no
	// worker was listed. The plain one is dropped when a non-deferred answer goes out there, a worker receipt stays while its worker runs.
	const receipted = new Set<string>();
	const receiptKey = (target: string, id = "") => `${target}\u0000${id}`;
	// Workers whose result was read in another conversation's turn and whose request was asked again (once per worker).
	const askedBack = boundedSet<string>(500);
	// Worker id -> the request it was spawned for (bgwork.ts reads it too), and the workers whose results the session was just woken with, oldest first.
	const links = new Map((deps.links ?? []).map(l => [l.id, l]));
	const woke: Woke[] = [];
	const saveLinks = () => {
		for (const [id, l] of links) if (Date.now() - l.at > LINK_MAX_AGE_MS || links.size > MAX_LINKS) links.delete(id);
		deps.persistLinks?.([...links.values()]);
	};
	function link(id: string, to: { target: string; replyTo?: string; handedId?: string }, description?: string): WorkLink {
		const known = links.get(id);
		if (known) return known;
		const l: WorkLink = { id, target: to.target, ...(to.replyTo ? { replyTo: to.replyTo } : {}), ...(to.handedId ? { handedId: to.handedId } : {}), at: Date.now(), ...(description ? { description } : {}) };
		links.set(id, l);
		saveLinks();
		return l;
	}
	const linksOf = (p: { target?: string; replyTo?: string; from?: string; handedId?: string }) => [...links.values()].filter(l => (l.target === p.target && l.replyTo === p.replyTo && l.handedId === dispatchOf(p)) || (p.replyTo !== undefined && l.also?.includes(p.replyTo)));
	const turns: Turn[] = [];
	const closeTurn = () => { const t = turns.at(-1); if (t && t.end === undefined) t.end = Date.now(); };
	const openDeferred = () => deferred.filter(p => !p.done && !isAnswered(settledKey(p)) && Date.now() - p.at <= DEFER_MAX_AGE_MS);

	/** A worker still running in another conversation whose request is still waiting: its answer may arrive while this turn runs. */
	function otherConversation(target: string): WorkRow | undefined {
		const waiting = new Set(openDeferred().map(p => p.target));
		return (deps.work?.() ?? []).find(w => (w.status === "running" || w.status === "stalled") && w.target !== undefined && waiting.has(w.target) && !sameConv(w.target, target));
	}

	const pending = (p: Prompt): Pending => ({ text: p.text, at: p.at, target: p.target, replyTo: p.replyTo, ...(p.refs?.length ? { refs: p.refs } : {}), ...(p.quoted?.length ? { quoted: p.quoted } : {}), ...(p.deferred ? { deferred: p.deferred } : {}), ...labels(p) });
	const save = () => {
		const live = openDeferred();
		if (live.length !== deferred.length) deferred.splice(0, deferred.length, ...live);
		const open = [...live.filter(p => p !== current), ...(current && !current.done ? [current] : []), ...prompts.filter(p => !p.cancelled)].filter(p => !isAnswered(settledKey(p))).map(pending);
		deps.persist(open);
	};
	const isAnswered = (replyTo?: string) => replyTo !== undefined && (answered.has(replyTo) || deps.pending?.(replyTo) === true);
	/** The requests still waiting on this worker, oldest first. */
	const tiedOpen = (l: WorkLink) => openDeferred().filter(d => linksOf(d).includes(l)).sort((a, b) => a.at - b.at);
	/** Did the running work wake this run (the wake is not for a prompted turn)? */
	const wokenRun = () => woke.some(w => !w.in);
	// The run started from a user frame nothing delivered explains (a schedule's raw text, a runtime's own message): its answer is its own, no request's.
	let unpairedRun = false;
	let resultTo: { target: string; from?: string } | undefined;   // where this woken run already delivered a worker's result; its later answers (no new wake) restate it there only

	/** Records that the owner message `replyTo` got an answer. */
	function markAnswered(replyTo: string | undefined | null): void {
		if (!replyTo) return;
		answered.delete(replyTo); answered.add(replyTo);
		if (answered.size > MAX_ANSWERED) answered.delete(answered.values().next().value!);
		const touches = (p: Prompt | undefined) => Boolean(p && (settledKey(p) === replyTo || p.replyTo === replyTo || p.refs?.includes(replyTo)));
		if (touches(current) || deferred.some(touches) || prompts.some(touches)) save();
	}

	const burst = createBurst(prompts, { ...deps, isAnswered, markAnswered, save });

	/**
	 * Delivers one prompt; true when it was steered into the running turn. Only a message of the conversation that turn answers is
	 * steered in: another conversation's message waits as its own prompt, so one turn never mixes two conversations and its answer
	 * cannot land in the wrong one (2026-10-28 21:44 KST: a mail thread's question was steered into a KTX run and the KTX answer
	 * was posted in the mail thread). The owner's next message while that run goes on after its first stop joins it too; behind a
	 * prompt that has not started yet it gathers (hub/promptburst.ts).
	 */
	function deliver(text: string, reply?: Reply): boolean {
		const running = Boolean(!reply?.from && !reply?.handback && !reply?.quiet && !reply?.bookkeeping && !reply?.run && current?.target && !current.from && reply && sameConv(current.target, reply.target) && (!current.done || (reply.owner && !current.cancelled)));
		// A turn that answers no request of ours (a woken run, a session report) does not take the owner's message: it waits as its own prompt and gets a turn of its own.
		const steered = deps.working() && running;
		const gather = !steered && reply?.owner === true && burst.gathers(reply.target);
		// A new owner turn for a conversation whose background worker is still running starts with a note naming that worker, so the
		// orchestrator passes a follow-up to it (task_send) instead of spawning a second worker for the same job (owner 2026-10-30:
		// four follow-ups to one posting job). The Prompt keeps the text as delivered: onPrompt pairs by it and a replay re-sends it.
		const worker = !steered && !gather && reply?.owner ? deps.workFor?.(reply.target) : undefined;
		if (worker && deps.joinNote && !deps.hasJoinNote?.(text)) text = `${deps.joinNote(worker)}\n\n${text}`;
		// A worker of another conversation may report during this turn (OmO injects its completion into the running run): its answer
		// belongs to its own conversation, not to this prompt's (2026-10-31 06:36 UTC, A's answer was posted into B).
		const elsewhere = reply?.owner && !gather && deps.foreignNote && !deps.hasForeignNote?.(text) ? otherConversation(reply.target) : undefined;
		if (elsewhere?.target) text = `${text}\n\n${deps.foreignNote!(elsewhere, elsewhere.target)}`;
		const cards = reply?.owner && !gather && !deps.hasCardsNote?.(text) ? deps.cardsNote?.(reply.target) : undefined;
		if (cards) text = `${cards}\n\n${text}`;
		const told = reply?.owner && !gather ? deps.askerNotes?.() : undefined;
		if (told) text = `${told}\n\n${text}`;
		const prompt: Prompt = { key: text.slice(0, 300), text, at: Date.now(), target: reply?.target, replyTo: reply?.replyTo || undefined, ...(reply?.refs?.length ? { refs: reply.refs } : {}), ...(reply?.quoted?.length ? { quoted: reply.quoted } : {}), sent: [], steered, ...(reply?.owner ? { owner: true } : {}), ...(reply?.deep ? { deep: true } : {}), ...(gather ? { gathered: true } : {}), ...labels(reply ?? {}) };
		prompts.push(prompt);
		if (prompts.length > MAX_PROMPTS) prompts.splice(0, prompts.length - MAX_PROMPTS);
		if (reply?.owner) {
			owners.push({ target: reply.target, replyTo: reply.replyTo || undefined, at: prompt.at, prompt });
			if (owners.length > MAX_RECENT) owners.splice(0, owners.length - MAX_RECENT);
		}
		save();
		if (gather) return void burst.gathered(), false;
		if (!steered) {
			// A turn still owes an answer, yet the orchestrator does not look busy: logged to find why (10-20 17:19).
			if (reply && deps.working()) deps.log(`message for ${reply.target} waits as its own prompt: the running turn answers ${current && !current.done ? (current.target ?? "-") : "no request of ours"}`);
			deps.deliver(text, Boolean(reply?.owner), reply?.deep);
			return false;
		}
		const note = deps.note(reply!.target, reply!.replyTo, text);
		prompt.noted = note.trim();
		if (deps.steer(note) !== false) {
			// The owner's message is answered in this turn's final answer, so that answer must be posted, not kept as a quiet line.
			if (current?.quiet) {
				delete current.quiet;
				save();
			}
			return true;
		}
		prompt.noted = undefined;
		// The turn ended between the check and the steer: the message goes in as a normal prompt instead of waiting.
		prompts.at(-1)!.steered = false;
		deps.deliver(text, Boolean(reply?.owner), reply?.deep);
		return false;
	}

	const resolveReplyTo = (target: string, replyTo?: string) => resolveSendReplyTo(target, replyTo, { current, prompts, deferred, openDeferred: openDeferred(), woke, links, tiedOpen, isAnswered, resultFor });
	/** Records a dotz_send: the turn's current prompt has now sent this part, and a steered prompt it answers is settled. Returns the request it answers, which the post must carry: the wake is spent here. */
	function sent(target: string, text: string, replyTo?: string): string | undefined {
		current?.sent.push({ target, text: text.trim() });
		remember(recentSent, target, text.trim());
		if (laterParts(text).later) return undefined;
		const resolved = resolveReplyTo(target, replyTo);
		if (resolved.correctedFrom && resolved.replyTo) deps.log(`dotz_send reply_to ${resolved.correctedFrom} corrected to ${resolved.replyTo} in ${target} (${resolved.reason})`);
		const ref = resolved.replyTo;
		const answersCurrent = Boolean(current && !current.done && !current.from && current.target && sameConv(current.target, target) && ref && matchesPrompt(current, ref));
		if (answersCurrent) { current!.done = true; burst.close(target, current!.refs ?? []); save(); }
		if (!current || ref) {
			const d = ref ? openDeferred().find(p => p.target !== undefined && sameConv(p.target, target) && matchesPrompt(p, ref)) : undefined;
			if (d) { d.done = true; burst.close(target, d.refs ?? []); save(); }
			const closedTarget = closeResults(d?.replyTo ?? ref, answersCurrent ? current : undefined);
			if (!current && closedTarget && !resultTo) resultTo = { target: closedTarget };
		}
		markAnswered(ref);
		if (current?.done && !answersCurrent && ref && burst.find(target, ref)?.seen) (current.steeredSent ??= []).push(ref);
		const settled = burst.settle(target, ref);
		return ref ?? settled;
	}

	const repeated = (target: string, text: string): boolean => !!text.trim() && recentSent.some(s => sameConv(s.target, target) && [text.trim(), stripLater(text).trim()].includes(s.text) && Date.now() - s.at <= RESEND_MS);
	function holdEarly(target: string, text: string, replyTo?: string): boolean {
		const p = current;
		if (!p || p.done || p.from || p.target !== target || !text.trim()) return false;
		if (burst.find(target, replyTo)) return false;
		if (replyTo && !p.held?.length && matchesPrompt(p, replyTo) && burst.find(target)) return false;
		if (replyTo && openDeferred().some(d => d.target !== undefined && sameConv(d.target, target) && matchesPrompt(d, replyTo))) return false;
		(p.held ??= []).push(stripLater(text).trim());
		remember(recentSent, target, stripLater(text).trim());
		deps.log(`held an early send to ${target} until the turn's answer (${text.trim().length} chars)`);
		return true;
	}
	/** A turn ended without a final answer to carry its held early sends: they go out now, once, as one note that settles nothing (with `extra`, what the turn wrote around [later]). */
	const flushHeld = (p: Prompt, extra = "") => { const held = p.held ?? [], text = [...held, extra].filter(Boolean).join("\n\n"), target = p.target; p.held = undefined; if (target && text && !p.from && deps.interim) void Promise.resolve(deps.interim(target, text)).then(sent => { if (held.length && sent !== false) deps.clearProgress(target); }); };   // held text is also on the progress line: the posted note replaces it, as a final answer does

	// What was steered into a cancelled request may still wait in the runtime's queue, and the runtime starts a turn with it after the
	// abort (2026-10-28 live check: the turn came back 1 s after 중단 and answered). onPrompt tells the caller to abort that turn too.
	let cancelledNotes: { text: string; at: number }[] = [];

	/**
	 * The owner's 중단 (the web stop button, /abort): the running turn's request ends here, unanswered on purpose. Its prompt, the
	 * messages steered into it and the requests of that conversation still waiting on background workers are closed, so the idle hook
	 * does not deliver them again, a restart does not replay them, and a late answer for them is dropped. Returns the conversation.
	 */
	function cancel(): string | undefined {
		const p = current;
		const target = p?.target;
		if (!p || (p.done && !prompts.some(q => (q.steered || q.gathered) && q.target !== undefined && target !== undefined && sameConv(q.target, target)))) return undefined;
		const here = (q: Prompt) => q.target === target || (q.target !== undefined && target !== undefined && sameConv(q.target, target));
		Object.assign(p, { done: true, cancelled: true, last: undefined, held: undefined });
		for (const q of prompts.filter(q => (q.steered || q.gathered) && here(q))) {
			q.cancelled = true;
			prompts.splice(prompts.indexOf(q), 1);
			cancelledNotes.push({ text: q.text, at: Date.now() });
		}
		// Messages of that conversation sent while it worked wait in the runtime's queue as next prompts: each is stopped when it starts.
		for (const q of prompts.filter(q => !q.steered && here(q))) Object.assign(q, { cancelled: true, done: true });
		for (const d of openDeferred().filter(d => d.target === target)) Object.assign(d, { done: true, cancelled: true });
		for (const l of links.values()) if (l.target === target) l.cancelled = true;
		saveLinks();
		for (const o of owners.filter(o => o.target === target && o.prompt && !o.prompt.done)) Object.assign(o.prompt!, { done: true, cancelled: true });
		deps.log(`turn for ${target ?? "-"} cancelled by the owner`);
		save();
		return target;
	}

	/** The current turn's answer goes to `to` instead of `from` (work that moved into a lane's thread is answered there). */
	function retarget(from: string, to: string): void {
		if (current && !current.done && current.target === from) current.target = to;
	}

	/** omp started a prompt: pair it with the delivered one it came from. Returns true when the turn that just started carries only messages of a request the owner cancelled: the caller aborts it. */
	function onPrompt(text: string): boolean {
		cancelledNotes = cancelledNotes.filter(n => Date.now() - n.at <= CANCEL_NOTE_MS);
		if (deps.isNote(text) && cancelledNotes.some(n => text.includes(n.text)) && (!current || current.done)) {
			cancelledNotes = cancelledNotes.filter(n => !text.includes(n.text));
			deps.log("a turn started with a message of a cancelled request; it is stopped");
			return true;
		}
		// Notes steered into a running turn are not new requests: the turn keeps answering the prompt it started with.
		if (deps.isNote(text)) return void burst.see(text), false;
		// The harness's own mid-turn injections (OmO: `<system-reminder>` when a detached cell finishes, `<omo-senpi-task>`,
		// `<dotz-worker-report>`) are not prompts either; clearing `current` on them dropped the turn's final answer (owner
		// 2026-10-20: "작업 끝나도 보고 안하는거", the 17:18 web turn). Only match known harness/runtime XML tags so a real
		// user message starting with `<` (e.g. `<공지>`, `<html>`) still pairs normally.
		if (/^<(?:system-reminder|omo-[a-z0-9-]+|dotz-[a-z0-9-]+|task-[a-z0-9-]+|local-command-[a-z0-9-]+|command-[a-z0-9-]+|context-[a-z0-9-]+)\b/i.test(text.trimStart())) return false;
		for (const q of prompts.filter(q => q.cancelled && Date.now() - q.at > CANCEL_NOTE_MS)) prompts.splice(prompts.indexOf(q), 1);
		const i = prompts.findIndex(p => !p.steered && !p.gathered && text.includes(p.key));
		const started = prompts[i];
		if (i >= 0 && started!.cancelled) {
			prompts.splice(i, 1);
			deps.log("a turn started with a message the owner cancelled; it is stopped");
			return true;
		}
		// omp runs prompts in the order they were delivered, so a prompt older than the one that just started was taken into a
		// turn already. A lane report (no target, no message id) has no answer that could settle it: it was consumed by that turn,
		// and kept it would be replayed after the next restart (2026-10-23, a morning [done] came back at 08:48).
		if (i > 0) {
			const used = prompts.slice(0, i).filter(p => !p.steered && !p.target && !p.replyTo);
			for (const p of used) prompts.splice(prompts.indexOf(p), 1);
			if (used.length) deps.log(`${used.length} earlier prompt(s) without a message were consumed by a turn and are not kept for a replay`);
		}
		if (i < 0 && current && !current.done) {
			// A user frame the gateway did not deliver (raw text admitted into the run, a runtime's own message): the turn is
			// still answering the prompt it started with, so its answer must not lose its prompt (2026-10-20 10:43Z, 10:52Z).
			if (!current.unmatched) deps.log(`a user prompt matched nothing delivered; the running turn keeps its prompt for ${current.target ?? "-"}: ${text.trim().slice(0, 80)}`);
			current.unmatched = true;
			return false;
		}
		closeTurn();
		resultTo = undefined;
		current = started && prompts.splice(prompts.indexOf(started), 1)[0];   // not by `i`: the prompts dropped above moved it (2026-11-04 15:52: the turn lost its prompt)
		unpairedRun = !current;
		if (current) {
			turns.push({ prompt: current, start: Date.now() });
			if (turns.length > MAX_TURNS) turns.shift();
		}
		// A prompt redelivered at idle waits in the runtime's queue and cannot be taken back; if a dotz_send answered its message
		// meanwhile (2026-10-22 00:32, web 3e7dd934), it still starts as a turn, but that turn's own answer would only repeat the first.
		// Work another session handed over (dotz_conv send main) carries that session's owner message only as its place: the session's own answer
		// to the owner does not answer it, only an answer to that same hand-over does (settledKey; 2026-11-23: four of main's answers were dropped).
		if (current && ((!current.from && !current.handback) || current.handedId) && isAnswered(settledKey(current))) {
			current.done = true;
			deps.log(`the prompt for ${current.target ?? "-"} was already answered by a dotz_send; this turn's answer is dropped`);
		}
		if (current?.target && !current.from) burst.release(current.target);
		save();
		return false;
	}

	/** Any assistant text of the running turn: the safety net's answer when the turn ends without a stop. */
	function onText(text: string): void {
		if (current && !current.done && text.trim()) current.last = text;
	}

	/**
	 * The orchestrator went idle: a prompt the turn never answered (no stop with text: aborted, cut off, a lost pairing)
	 * gets the turn's last text, so an answer is never dropped without a trace (owner 2026-10-20: "작업 끝나도 보고 안하는거").
	 */
	function settleTurn(failed = false): void {
		const p = current;
		resultTo = undefined;
		if (!p) {
			unpairedRun = false;
			askLeftover();
			return deps.turnEnded?.();
		}
		// A turn stopped by a provider error before it wrote anything is not answered: its request stays open like a deferred one, so the
		// run that resumes after the pause answers it in its own conversation and a restart replays it (2026-10-28 13:25Z on the Mac mini:
		// the owner's message was closed as a turn that wrote no text while the account was rate-limited, and never answered).
		// The silent-wait nudge is no request: the requests it names stay open on their own (2026-11-11: each nudge a usage limit stopped
		// became one more id-less request, with a new time, so the bounded nudge started over for it).
		if (failed && !p.done && p.target && !p.deferred && !p.last && !p.fallback && !p.cancelled && !deps.regenerated?.(p.text)) {
			p.deferred = true;
			p.retry = true;
			deferred.push(p);
			deps.log(`turn for ${p.target} stopped on an error before answering; its request stays open for the retry`);
			flushHeld(p);
			closeTurn();
			current = undefined;
			woke.length = 0;
			save();
			return;
		}
		// The run is over: a run that starts next without a prompt of ours (OmO wakes the session when a task worker finishes,
		// also right after a restart) is a new one and must not be taken for a continuation of this prompt (2026-10-20 12:51Z).
		if (!p.done && p.target && !p.deferred) {
			deps.log(`turn ended without an answer to ${p.target}; ${p.last ? "sending its last text" : "it wrote no text"}`);
			// No text and nothing sent for a message of ours (a nudge for a request already waiting is not one): the owner is told, not left with a closed request and no answer.
			const unanswered = p.replyTo !== undefined && !isAnswered(p.replyTo) && !p.sent.some(s => sameConv(s.target, p.target!)) && !openDeferred().some(d => d.replyTo === p.replyTo);
			if (p.last || p.held?.length || p.fallback) onAnswer(p.last ?? "");
			else if (unanswered && deps.noAnswerNote) onAnswer(deps.noAnswerNote());
			else {
				p.done = true;
				if (p.run) deps.ran?.(p.run, p.sent.length ? "answered" : "failed");
			}
		}
		flushHeld(p);
		closeTurn();
		current = undefined;
		askBack(p.target);
		askLeftover(p.target);
		save();
		deps.turnEnded?.(p.text);
	}

	const { askLeftover, askBack } = createAskAgain({ deps, woke, links, askedBack, turns, saveLinks, tiedOpen, linksOf, openDeferred, deliver });

	/**
	 * The owner message the turn running at `at` (ms) was answering: a new turn replaces it, a message steered into the turn
	 * or answered with a dotz_send reply_to does not move it. Undefined when no turn of ours was running then (a run a
	 * worker's result woke, or one before this process started).
	 */
	function turnAt(at: number): { target: string; replyTo?: string; handedId?: string } | undefined {
		const t = turns.findLast(x => x.start <= at);
		if (!t || (t.end !== undefined && at > t.end + TURN_SLACK_MS) || !t.prompt.target) return undefined;
		return { target: t.prompt.target, ...(t.prompt.replyTo ? { replyTo: t.prompt.replyTo } : {}), ...(dispatchOf(t.prompt) ? { handedId: dispatchOf(t.prompt) } : {}) };
	}

	/** The request a provider error stopped: the one label, besides a worker's link, that names where an answer with no prompt goes. */
	function orphanTarget(fromWorker: boolean): OwnerMessage | undefined {
		const stopped = fromWorker ? undefined : openDeferred().find(p => p.retry);
		return stopped?.target ? { target: stopped.target, replyTo: stopped.replyTo, at: stopped.at, prompt: stopped } : undefined;
	}
	/** Where a real answer with no label goes: home, naming no message (hub.log 2026-11-04T04:20:25Z, 823 chars lost to a pairing guess). */
	const home = (): OwnerMessage => ({ target: deps.home ?? "web", at: Date.now() });

	/** OmO said these workers finished, so a run is reading their results. A delivered result that is only a housekeeping line is followed by the real report. */
	function workersDone(ids: string[]): void {
		for (const id of ids) {
			woke.push({ id, at: Date.now(), ...(current && !current.done && !current.deferred ? { in: current } : {}) });
			const report = deps.report?.(id);
			// A leading `<` keeps this out of the prompt pairing (onPrompt), as OmO's own injected notes.
			if (report) deps.steer(`<dotz-worker-report task="${id}">\n${report.slice(0, REPORT_NOTE_CHARS)}\n</dotz-worker-report>`);
		}
	}

	/** The running turn passed a message to these workers (task_send): if it ends in [later], its request waits on them. */
	function workersSteered(ids: string[]): void {
		if (current && !current.done) (current.told ??= []).push(...ids);
	}

	/** A follow-up deferred to a worker: it waits on that worker's result, and a worker revived for it reports again. */
	function tie(l: WorkLink, p: Prompt): void {
		if (p.replyTo && p.replyTo !== l.replyTo && !l.also?.includes(p.replyTo)) l.also = [...(l.also ?? []), p.replyTo];
		l.delivered = false;
		l.read = false;
		saveLinks();
	}

	/** The owner message a turn's worker serves: the turn's own, else (a note started the turn: a new session's history) the newest one steered in; without it the open-request check asked for a second answer (st_01a1aa4c). */
	const requestOf = (p: Prompt) => (p.from ? p.replyTo : p.replyTo ?? prompts.findLast(q => q.steered && q.replyTo && q.target === p.target)?.replyTo);
	/** Workers the runtime just spawned: the running turn's request is theirs; a run no prompt started serves the request of the worker that woke it. */
	function workersSpawned(workers: { id: string; description?: string }[]): void {
		if (current?.target) {
			for (const w of workers) link(w.id, { target: current.target, replyTo: requestOf(current), handedId: dispatchOf(current) }, w.description);
			return;
		}
		const woken: { target: string; replyTo?: string; handedId?: string } | undefined = woke.map(w => links.get(w.id)).find(l => l !== undefined);
		// A run nothing woke (a lane report's turn) serves no request: its worker gets its line in the conversation that waits, and no message (st_01a1a761 was tied to an unrelated newest request).
		const waiting = openDeferred().at(-1)?.target;
		const to = woken ?? (waiting ? { target: waiting } : undefined);
		if (!to) return;
		for (const w of workers) receipt(link(w.id, { target: to.target, replyTo: to.replyTo, handedId: to.handedId }, w.description), to.handedId && deferred.some(d => d.from && dispatchOf(d) === to.handedId) ? home().target : to.target);
	}

	const receiptedWorker = (l: WorkLink, to = l.target) => l.receipted === true || receipted.has(receiptKey(to, l.id));
	/** The one visible line of a worker (a gateway note: it settles no prompt). */
	function receipt(l: WorkLink, to = l.target): void {
		if (receiptedWorker(l, to)) return;
		const took = (l.description ?? deps.work?.().find(w => w.id === l.id)?.description)?.trim();
		receipted.add(receiptKey(to, l.id));
		if (receipted.size > MAX_ANSWERED) receipted.delete(receipted.values().next().value!);
		l.receipted = true;
		saveLinks();
		deps.log(`the answer to ${to} is deferred to worker ${l.id}`);
		deps.announce?.(to, took ? `백그라운드 작업으로 맡겼어요: ${took}` : "백그라운드 작업으로 맡겼어요", l.id);
	}

	const turnFrom = (p: Prompt) => (turns.at(-1)?.prompt === p ? turns.at(-1)!.start : p.at) - TURN_SLACK_MS;
	/** The workers this turn spawned, by the runtime's own spawn event or by the task store's start time, without a line yet. */
	function newWorkers(p: Prompt): WorkLink[] {
		const from = turnFrom(p);
		for (const w of deps.work?.() ?? [])
			if ((w.status === "running" || w.status === "stalled") && w.startedAt >= from && (!w.target || sameConv(w.target, p.target!))) link(w.id, { target: p.target!, replyTo: requestOf(p), handedId: dispatchOf(p) }, w.description);
		return linksOf({ target: p.target, replyTo: requestOf(p), from: p.from, handedId: p.handedId }).filter(l => l.at >= from && !receiptedWorker(l));
	}

	const nextResult = (): WorkLink | undefined => pickNextResult({ woke, links, deferred, tiedOpen, isAnswered, work: deps.work?.() ?? [] });
	const resultFor = (target: string): string | undefined => findResultFor(target, { woke, links, deferred, tiedOpen, isAnswered });
	/** The request was answered: the results that woke the session for it are spent. `of`: the prompt whose answer it was, so another hand-over of the same owner message keeps its results. */
	function closeResults(replyTo: string | undefined, of?: Prompt): string | undefined {
		if (!replyTo) return undefined;
		let closedTarget: string | undefined;
		const isFor = (l?: WorkLink) => l !== undefined && ((l.replyTo === replyTo && (!of || l.handedId === dispatchOf(of))) || l.also?.includes(replyTo) === true);
		for (const id of new Set([...woke.map(w => w.id), ...askedBack])) {
			const l = links.get(id);
			if (!l || !isFor(l)) continue;
			const wasWoken = woke.some(w => w.id === id && !w.in);
			for (const w of woke.filter(w => w.id === id)) woke.splice(woke.indexOf(w), 1);
			if (l.delivered) continue;
			l.delivered = true;
			if (wasWoken && !closedTarget) closedTarget = l.target;
			for (const d of tiedOpen(l)) d.done = true;
			saveLinks();
			save();
		}
		return closedTarget;
	}

	/** An answer that came without a prompt: to the request of the worker whose result it carries (handed back when that request was handed over), else the label rules above, else home; never a repeat of what was already sent there. */
	function onOrphanAnswer(text: string): void {
		const { later, text: t } = turnEnd(deps, text);
		if (later) {
			for (const w of woke) w.waited = true;
			const open = openDeferred();
			if (t) deps.interim?.((orphanTarget(wokenRun()) ?? home()).target, t);
			return void deps.log(waitsOnRunning(open, linksOf, deps.work?.() ?? []) ? `woken run kept waiting on running worker(s); ${open.length} deferred prompt(s) keep waiting` : `a run without a prompt said [later]; ${open.length} deferred prompt(s) keep waiting`);
		}
		// Keepalive "ok" and "-" have no prompt by design.
		if (t.length <= 3) return;
		if (isSilent(t)) return void deps.log(`a no-op answer without a prompt was not posted: ${t.slice(0, 160)}`);
		const fromWorker = wokenRun();
		const result = fromWorker || !unpairedRun ? nextResult() : undefined;
		// The oldest request waiting on this worker takes the reply; the others of that worker close with it.
		const tied = result ? tiedOpen(result) : [];
		const ask = tied[0];
		const resultReply = result ? (ask ? ask.replyTo : result.handedId || !isAnswered(result.replyTo) ? result.replyTo : undefined) : undefined;
		if (result) {
			result.delivered = true;
			if (fromWorker) resultTo = { target: result.target, from: ask?.from };
			saveLinks();
			deps.log(`the result of ${result.id} goes to its request ${resultReply ?? "(no id)"} in ${result.target}`);
		}
		if (!result && !fromWorker && resultTo?.from) return void deps.log(`a restatement of a result handed back to ${resultTo.from} was not posted (${t.length} chars)`);
		const to: OwnerMessage = result ? { target: ask?.target ?? result.target, replyTo: resultReply, at: result.at, prompt: ask ?? (resultReply ? deferred.find(d => d.target === result.target && d.replyTo === resultReply && dispatchOf(d) === result.handedId) : undefined) } : !fromWorker && resultTo ? { target: resultTo.target, at: Date.now() } : (orphanTarget(fromWorker) ?? home());
		if (to.prompt?.cancelled || result?.cancelled) return void deps.log(`an answer for a request the owner cancelled was dropped (${t.length} chars)`);
		if (recentSent.some(s => sameConv(s.target, to.target) && Date.now() - s.at <= ORPHAN_MAX_AGE_MS && (s.text.includes(t) || (head(t).length >= NEAR_MIN && head(s.text) === head(t))))) return;
		deps.log(result ? `worker ${result.id} answered its request${to.replyTo ? ` ${to.replyTo}` : ""} in ${to.target} (${t.length} chars): ${t.slice(0, 80)}` : `an answer had no prompt; sent to ${to.replyTo ?? "no message"} in ${to.target} (${t.length} chars): ${t.slice(0, 80)}`);
		remember(recentSent, to.target, t, true);
		// The message this answers is settled wherever it is still listed (the owner's list, a deferred wait, a steered note), so its
		// working / waiting state ends with the answer and a restart does not replay it.
		if (to.prompt) to.prompt.done = true;
		for (const d of tied) d.done = true;
		for (const d of deferred) if (d.target === to.target && d.replyTo !== undefined && d.replyTo === to.replyTo && dispatchOf(d) === (to.prompt ? dispatchOf(to.prompt) : result?.handedId)) d.done = true;
		if (to.replyTo && !to.prompt?.from) burst.settle(to.target, to.replyTo);
		save();
		const settle = () => {
			markAnswered(to.prompt ? settledKey(to.prompt) : result ? linkKey(result) : to.replyTo);
			burst.close(to.target, to.prompt?.refs ?? []);
			for (const d of tied) {
				markAnswered(settledKey(d));
				burst.close(to.target, d.refs ?? []);
			}
		};
		const via = deps.handBack ? to.prompt?.from : undefined;
		if (!via && rewrite(to.prompt ?? { key: "", text: "", at: Date.now(), target: to.target, replyTo: to.replyTo, sent: [] }, t, to.replyTo, to.prompt?.refs)) return save();
		deps.answering?.(t, to.replyTo);
		if (via) return (deps.handBack!(via, t, to.replyTo), settle());
		const run = to.prompt?.run;
		void deps
			.post(to.target, t, to.replyTo, { ...(to.prompt && hushedAnswer(to.prompt, t, id => !isAnswered(id))), ...postedRun(run), ...(to.prompt?.handedId ? { handed_id: to.prompt.handedId } : {}) })
			.then(r => {
				if (!r.delivered) return;
				if (run) deps.ran?.(run, "answered");
				settle();
				deps.clearProgress(to.target);
			})
			.catch(e => deps.log(`reply to ${to.target} failed: ${e}`));
	}

	/** The answer of a turn no owner message waits on (a lane report, a watch with no channel): home, so a question in it reaches the owner
	 * (2026-11-30: an [ask] at the end of a lane report turn went nowhere). A question that rewords the session [ask] the turn heard is not asked twice. */
	function answerUnasked(p: Prompt, t: string): void {
		const to = home().target;
		if (ASK_ITEM.test(p.text) && (parseTone(t).tone === "ask" || parseDecisions(t).blocks.length)) return void deps.log(`an answer that repeats the session's open question was not posted (${t.length} chars)`);
		if (p.sent.length && !isLoud(t) && !parseDecisions(t).blocks.length) return void deps.log(`trailing confirmation after dotz_send was not posted to ${to} (${t.length} chars)`);
		if (p.sent.some(s => sameConv(s.target, to) && s.text.includes(t))) return;
		if (holdForRewrite(deps, prompts, deliver, { ...p, target: to }, t, undefined, undefined, true)) return;
		p.sent.push({ target: to, text: t });
		remember(recentSent, to, t);
		deps.log(`the answer of a turn no one waits on goes to ${to} (${t.length} chars): ${t.slice(0, 80)}`);
		void deps.post(to, t, undefined, postedRun(p.run)).catch(e => deps.log(`reply to ${to} failed: ${e}`));
	}

	const rewrite = (p: Prompt, text: string, replyTo: string | undefined, refs: string[] | undefined) => holdForRewrite(deps, prompts, deliver, p, text, replyTo, refs);

	/** A later stop of a run whose prompt was answered: it answers what landed in the run since, and is posted with them. */
	function onContinued(p: Prompt, text: string): void {
		const { later, text: t } = turnEnd(deps, text), target = p.target;
		const replyTo = target ? (burst.seen(target).findLast(q => q.replyTo)?.replyTo ?? p.steeredSent?.at(-1)) : undefined;
		if (!target || p.cancelled || later || isSilent(t) || (!burst.seen(target).length && !p.steeredSent?.length)) return;   // a steered message this run's dotz_send settled still counts: the stop may answer the rest of it
		if (rewrite(p, t, replyTo, undefined)) return;
		const key = head(t);
		if (p.sent.some(s => sameConv(s.target, target) && (s.text.includes(t) || (key.length >= NEAR_MIN && head(s.text) === key)))) return;
		const ids = burst.cover(target);
		save();
		deps.answering?.(t, replyTo);
		p.sent.push({ target, text: t });
		void deps
			.post(target, t, replyTo)
			.then(r => {
				if (!r.delivered) return;
				burst.close(target, ids);
				deps.clearProgress(target);
			})
			.catch(e => deps.log(`reply to ${target} failed: ${e}`));
	}

	/** An assistant stop: the turn's final answer goes to the channel that asked, once. */
	function onAnswer(text: string): void {
		const p = current;
		// A turn omp continues (steered notes) stops again; the prompt it started with was answered at the first stop.
		if (!p) return onOrphanAnswer(text);
		if (p.done) return onContinued(p, text);
		const { later, text: said } = turnEnd(deps, text);
		const t = rewriteText(p, said, later);
		if (later && !t && p.target && !p.deferred && !p.fallback && !p.laterRefused && deps.work && !deps.regenerated?.(p.text) && waitsOnNothing(p, { work: deps.work(), spawned: [...links.values()].map(l => l.at), from: turnFrom(p) })) {
			deps.log(`a bare [later] for ${p.target} waits on no worker; its request is asked once more to be finished or answered`);
			p.done = true;
			deliver(`${LATER_REFUSED}\n\n${p.text.slice(0, REPORT_NOTE_CHARS)}`, { target: p.target, replyTo: p.replyTo, refs: p.refs, ...(p.quoted?.length ? { quoted: p.quoted } : {}), ...labels(p) });
			return void Object.assign(prompts.at(-1)!, { sent: p.sent, held: p.held, laterRefused: true });
		}
		if (later && p.target && !p.deferred) {
			flushHeld(p, t);
			const steered = p.from ? [] : burst.takeSeen(p.target);
			const waiting: Prompt[] = [];
			const twin = p.replyTo ? openDeferred().some(d => d.replyTo === p.replyTo && dispatchOf(d) === dispatchOf(p)) : false;
			if (twin) p.done = true;
			else { p.deferred = true; deferred.push(p); waiting.push(p); }
			for (const q of steered) {
				Object.assign(q, { deferred: true, steered: false, noted: undefined, seen: undefined });
				if (!q.replyTo || !openDeferred().some(d => d.replyTo === q.replyTo && dispatchOf(d) === dispatchOf(q))) deferred.push(q);
				waiting.push(q);
			}
			const cardTo = p.from ? home().target : p.target, fresh = newWorkers(p);
			for (const l of fresh) {
				for (const q of steered) tie(l, q);
				receipt(l, cardTo);
			}
			const told = (p.told ?? []).flatMap(id => links.get(id) ?? []);
			for (const l of told) for (const q of waiting) tie(l, q);
			if (fresh.length || (twin && !steered.length)) return void save();
			const heard = told.at(-1);
			const w = heard ? { id: heard.id, description: heard.description ?? "" } : deps.workFor?.(cardTo);
			const unowned = !heard && w ? links.get(w.id) : undefined;
			if (unowned && !unowned.replyTo && !unowned.handedId && !unowned.also?.length) for (const q of waiting) tie(unowned, q);
			const took = w?.description.trim();
			const note = took ? `백그라운드 작업으로 맡겼어요: ${took}` : "백그라운드 작업으로 맡겼어요";
			// One receipt per worker (owner 2026-10-30: the same "유튜브 답글 게시" note came 4x in 2 minutes): a later deferral in the
			// conversation while that worker still runs is silent.
			const rk = receiptKey(cardTo, w?.id);
			if (receipted.has(rk) || (heard && receiptedWorker(heard, cardTo))) {
				const steeredNew = Boolean(heard && !p.from && (p.owner || Boolean(p.replyTo) || steered.length > 0));
				if (steeredNew && !t) {
					const forwarded = took ? `진행 중인 작업에 전달했어요: ${took}` : "진행 중인 작업에 전달했어요";
					deps.log(`the answer to ${cardTo} is forwarded to running worker ${heard!.id}`);
					deps.announce?.(cardTo, forwarded, heard!.id, true);
				} else {
					deps.log(`the answer to ${cardTo} is deferred again to ${w ? `worker ${w.id}` : "a background worker"}; receipt already sent`);
				}
			} else {
				receipted.add(rk);
				if (receipted.size > MAX_ANSWERED) receipted.delete(receipted.values().next().value!);
				deps.log(`the answer to ${cardTo} is deferred to a background worker`);
				if (!t) deps.announce?.(cardTo, note, w?.id);
			}
			save();
			return;
		}
		if (later) return flushHeld(p, t);
		p.done = true;
		if (rewrite(p, t, p.replyTo, p.refs)) return;
		const silent = isSilent(t);
		// A quiet check that found nothing to decide or report: one worklog line, no post, no push. Text it sent early with dotz_send stays a normal answer.
		const quiet = Boolean(p.quiet && !silent && t && !isLoud(t) && !p.held?.length && deps.quietNote);
		if (quiet && p.target) {
			deps.log(`a quiet check answer for ${p.target} was kept in the worklog`);
			deps.quietNote!(p.target, t);
		}
		// From here a quiet answer is handled like "-": it posts nothing, and what gathered behind the prompt is released as below.
		const hush = silent || quiet;
		if (hush && p.run) deps.ran?.(p.run, quiet ? "answered" : "silent");
		if (!hush) deps.answering?.(t, p.replyTo);
		if (silent && t !== "-") deps.log(`a no-op answer for ${p.target ?? "-"} was not posted: ${t.slice(0, 160)}`);
		if (p.target && !hush) receipted.delete(receiptKey(p.target));
		if (!hush) closeResults(p.replyTo, p);
		// The answer to the silent-wait reminder (it names no message here) settles the requests a provider error stopped before their own
		// answer came, and, like the answer to a note naming their worker (a failure handover), id-less ones whose workers all stopped
		// (2026-11-11: usage-limit stops; 2026-11-13: a worker failed at start, and the reminder kept coming). Any other answer with no
		// message id (another scheduled item, a quiet check) did not do their work, so it leaves them open for the run that resumes them.
		if (!hush && p.target && !p.replyTo) closeIdless(openDeferred(), p, linksOf, deps.work?.() ?? [], deps.regenerated?.(p.text) === true);
		const owned = Boolean(p.target && !p.from && !hush && burst.seen(p.target).some(q => q.owner));
		const ids = p.target && !p.from && !hush ? [...(p.refs ?? []), ...burst.cover(p.target)] : [];
		save();
		if (!p.target) return void (hush || !t || answerUnasked(p, t));
		const target = p.target;
		// Parts sent early with dotz_send do not replace the answer; skip it only when it repeats something already sent.
		const sentHere = p.sent.some(s => s.target === target);
		const held = p.held ?? []; p.held = undefined;
		// Also a repeat: the same first NEAR_CHARS normalized characters as something this turn already posted to that conversation ("tell web"
		// vs "chat", both the main web one). Handed work counts its held parts only: its session is still owed the answer that went there.
		const key = head(t);
		const prior = [...p.sent.filter(s => sameConv(s.target, target)).map(s => s.text), ...held];
		const recentDup = !p.from && recentSent.some(s => s.orphan && sameConv(s.target, target) && Date.now() - s.at <= ORPHAN_MAX_AGE_MS && s.text === t.trim());
		const repeat = hush || !t || recentDup || (p.from && deps.handBack ? held : prior).some(h => h.includes(t) || (key.length >= NEAR_MIN && head(h) === key));
		if (repeat && !held.length) {
			if (p.run && !hush) deps.ran?.(p.run, t || sentHere ? "answered" : "silent", owned);
			if (sentHere || recentDup) deps.clearProgress(target);
			return burst.close(target, ids);
		}
		const body = [...held, ...(repeat ? [] : [t])].join("\n\n");
		p.sent.push({ target, text: body });
		if (!p.from || !deps.handBack) remember(recentSent, target, body);
		// Work another session handed over is answered to that session, never posted in the conversation it names; quiet bookkeeping gets no reply.
		if (p.from && deps.handBack) {
			if (p.bookkeeping && !isLoud(body)) deps.log(`main's answer to bookkeeping from ${p.from} stays with main; it starts no turn there`); else deps.handBack(p.from, body, p.replyTo);
			markAnswered(settledKey(p)), closeHanded(openDeferred(), p, linksOf, deps.work?.() ?? []) && save();
			return burst.close(target, ids);
		}
		void deps
			.post(target, body, p.replyTo, { ...hushedAnswer(p, body, id => !isAnswered(id)), ...(owned ? {} : postedRun(p.run)), ...(p.handedId ? { handed_id: p.handedId } : {}) })
			.then(r => {
				if (!r.delivered) return;
				if (p.run) deps.ran?.(p.run, "answered", owned);
				markAnswered(p.replyTo), p.handedId && markAnswered(settledKey(p));
				burst.close(target, ids);
				deps.clearProgress(target);
			})
			.catch(e => deps.log(`reply to ${target} failed: ${e}`));
	}

	/** Delivers prompts that were never answered (the gateway stopped mid-turn) again; returns how many were replayed. */
	function replay(unanswered: Pending[], wrap: (text: string) => string): number {
		// A request waiting on a worker keeps waiting: its link says whose result answers it, and running the request again would repeat
		// that work. If that result never comes, the silent-wait check names the request (hub/waitcheck.ts).
		const rows = deps.work?.() ?? [];
		const failed = new Set(rows.filter(w => w.status === "failed").map(w => w.id));
		const live = new Set(rows.filter(w => w.status === "running" || w.status === "stalled").map(w => w.id));
		const inProcess = deps.inProcess?.() === true;
		const waits = (p: Pending) => p.deferred === true && linksOf(p).some(l => !l.delivered && !l.cancelled && (inProcess ? live.has(l.id) : !failed.has(l.id)));
		// An answer the conversation sent after a request came (final or interim, one for several messages, no ids) settles it (2026-11-30: 8 replayed
		// on each restart, answered twice); the owner's message after that answer still runs. One waiting on a live worker gets that worker's result.
		const fresh = unanswered.filter(p => {
			if (!p.text || Date.now() - (p.at ?? 0) >= REPLAY_MAX_AGE_MS) return false;
			if (deps.regenerated?.(p.text)) { deps.log(`not replaying a gateway nudge for ${p.target ?? "-"}: the silent-wait check sends it again if still due`); return false; }
			const done = isAnswered(settledKey(p)) || (p.run ? deps.runSettled?.(p.run) === true : Boolean(p.target && p.at && !waits(p) && !p.from && !p.handback && !p.handedId && deps.answeredSince?.(p.target, p.at, p.replyTo)));
			if (done) deps.log(`not replaying ${p.target ?? "-"} ${p.replyTo ?? "(no id)"} after the restart: already answered`);
			return !done;
		});
		const kept = fresh.filter(waits);
		const again = fresh.filter(p => !waits(p));
		const dead = inProcess ? again.flatMap(linksOf).filter(l => !l.delivered && !l.cancelled) : [];
		for (const l of dead) l.delivered = true;
		if (dead.length) saveLinks();
		for (const p of kept) deferred.push({ key: p.text.slice(0, 300), text: p.text, at: p.at ?? Date.now(), target: p.target, replyTo: p.replyTo || undefined, ...(p.refs?.length ? { refs: p.refs } : {}), ...(p.quoted?.length ? { quoted: p.quoted } : {}), sent: [], deferred: true, ...labels(p) });
		if (kept.length) { deps.log(`${kept.length} request(s) keep waiting on their workers after the restart`); save(); }
		if (again.length) deps.log(`replaying ${again.length} unanswered prompt(s) from before the restart`);
		for (const p of again) deliver(wrap(rejoin(deps, p)), p.target ? { target: p.target, replyTo: p.replyTo || undefined, refs: p.refs, ...(p.quoted?.length ? { quoted: p.quoted } : {}), ...labels(p) } : undefined);
		return again.length;
	}

	/** After an orchestrator restart: every prompt still open (queued, in the lost turn, deferred) is delivered again once, oldest first. */
	function reopen(wrap: (text: string) => string): { replayed: number; texts: string[] } {
		const open = [...openDeferred(), ...(current && !current.done ? [current] : []), ...prompts]
			.filter((p, i, all) => all.indexOf(p) === i)
			.filter(p => !p.cancelled)
			.filter(p => {
				const done = isAnswered(settledKey(p));
				if (done) deps.log(`not replaying ${p.target ?? "-"} ${p.replyTo} after the restart: already answered`);
				return !done;
			})
			.sort((a, b) => a.at - b.at)
			.map(pending);
		prompts.length = 0;
		deferred.length = 0;
		closeTurn();
		current = undefined;
		return { replayed: replay(open, wrap), texts: open.map(p => p.text) };
	}

	/** Deferred prompts young enough that a restart should wait for their worker. */
	const waitingOnWorkers = () => openDeferred().filter(p => Date.now() - p.at <= DEFER_BLOCKS_RESTART_MS).length;

	/** The deferred prompts still waiting for their worker's answer (bgwork.ts ties a worker to one of them). */
	const deferredOpen = () => openDeferred().flatMap(p => (p.target ? [{ target: p.target, replyTo: p.replyTo || undefined, at: p.at }] : []));

	/** The silent-wait check gave up on these after its last reminder (hub/waitcheck.ts): they stop being listed and are not replayed. */
	function dropOpen(list: { target: string; replyTo?: string; at: number }[]): void {
		for (const r of list) for (const d of openDeferred()) if (d.target === r.target && (d.replyTo || undefined) === (r.replyTo || undefined) && d.at === r.at) closeDropped(deps, d);
		save();
	}

	/** Requests waiting on background work, with the workers linked to them. */
	const openRequests = (): OpenRequest[] => {
		const omp = deps.inProcess?.() === true;
		return openDeferred().flatMap(p => (p.target ? [{ target: p.target, ...(p.replyTo ? { replyTo: p.replyTo } : {}), ...(p.from ? { from: p.from } : {}), ...(p.handback ? { handback: true as const } : {}), ...(p.bookkeeping ? { bookkeeping: true as const } : {}), ...(omp ? { omp: true as const } : {}), at: p.at, workers: waitedOn(linksOf(p), deps.work?.() ?? []).map(({ id, description }) => ({ id, ...(omp && deps.nameOf ? { name: deps.nameOf(id) } : {}), ...(description ? { description } : {}) })) }] : []));
	};

	/** Messages of this conversation with a turn of their own still to come: an answer to another message there does not settle them. */
	const waitingIds = (target: string): string[] => [...openDeferred(), ...prompts.filter(p => !p.seen)].flatMap(p => (p.target && !p.from && sameConv(p.target, target) ? [...new Set([...(p.refs ?? []), ...(p.replyTo ? [p.replyTo] : [])])] : []));

	return { deliver, settleSteered: burst.settle, resolveReplyTo, sent, repeated, holdEarly, cancel, retarget, markAnswered, isAnswered, redeliverSteered: burst.redeliver, onPrompt, onText, settleTurn, onAnswer, replay, reopen, waitingOnWorkers, deferredOpen, turnAt, queued: () => prompts.slice(), current: () => current, linkOf: (id: string) => links.get(id), link, workersSpawned, workersDone, workersSteered, resultFor, openRequests, dropOpen, waitingIds, stoppedByOwner: (replyTo: string) => turns.some(t => t.prompt.cancelled && (t.prompt.replyTo === replyTo || t.prompt.refs?.includes(replyTo))) };
}
