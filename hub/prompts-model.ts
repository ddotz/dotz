// The prompt queue's shapes and limits: types and constants that capture no state (the queue itself is prompts.ts).

import { sameConv } from "./promptburst.ts";

/** The schedule runs a prompt was fired for (hub/schedule-fire.ts): `ids` the run ids (a check group has several), `sk` the schedule's kind. */
export type RunLabel = { ids: string[]; sk: string };
/** What became of a run's turn: answered (posted, or kept as a quiet check line), silent (nothing to tell), failed (the turn ended with no text). */
export type RunOutcome = "answered" | "silent" | "failed";
export type Prompt = { key: string; text: string; at: number; target?: string; replyTo?: string; refs?: string[]; quoted?: string[]; sent: { target: string; text: string }[]; done?: boolean; doneAt?: number; steered?: boolean; noted?: string; seen?: boolean; gathered?: boolean; owner?: boolean; deep?: true; held?: string[]; last?: string; unmatched?: boolean; deferred?: boolean; cancelled?: boolean; told?: string[]; continuedTold?: string[]; retry?: boolean; from?: string; handback?: true; handedId?: string; quiet?: true; bookkeeping?: true; fallback?: string; laterRefused?: true; run?: RunLabel; steeredSent?: string[] };
/** An owner message the gateway delivered (or, from the inbox log, delivered before this process started). */
export type OwnerMessage = { target: string; replyTo?: string; at: number; prompt?: Prompt };
export type Pending = { text: string; at?: number; target?: string; replyTo?: string; refs?: string[]; quoted?: string[]; deferred?: boolean; from?: string; handback?: true; handedId?: string; quiet?: true; bookkeeping?: true; fallback?: string; run?: RunLabel };
/** A worker and the request it was spawned for (`handedId`: the hand-over, when that request is handed work). `also`: follow-ups deferred to it; `receipted`: its line was posted; `delivered`: an answer from its result went out; `read`: its result was read in a run that did not answer it. */
export type WorkLink = { id: string; target: string; replyTo?: string; handedId?: string; at: number; description?: string; also?: string[]; receipted?: boolean; delivered?: boolean; read?: boolean; cancelled?: boolean };
/** A request waiting on background work, for the gateway's silent-wait check (hub/waitcheck.ts). */
export type OpenRequest = { target: string; replyTo?: string; from?: string; handback?: true; bookkeeping?: true; omp?: true; at: number; workers: { id: string; name?: string; description?: string }[] };
/** One of this session's background workers, as hub/bgwork.ts lists it (running oldest first, then recently finished newest first). */
export type WorkRow = { id: string; description?: string; status: "running" | "stalled" | "done" | "failed"; target?: string; replyTo?: string; startedAt: number; endedAt?: number };
export type Reply = { target: string; replyTo?: string; refs?: string[]; quoted?: string[]; owner?: boolean; deep?: true; from?: string; handback?: true; handedId?: string; quiet?: true; bookkeeping?: true; fallback?: string; run?: RunLabel }; // deep: the owner's own words ask for deeper reasoning on this turn (hub/ultrathink.ts); fallback: the answer a rewrite turn replaces, posted as it was if that turn writes nothing; quiet: a system check, see deps.quietNote; refs: every message merged into this prompt
/** A worker's result the session was just woken with: `in` is the prompted turn it landed in, `waited` that the run it woke said [later]. */
export type Woke = { id: string; at: number; in?: Prompt; waited?: boolean };
/** A turn that ran from a delivered prompt, oldest first: a worker belongs to the turn it was spawned in. */
export type Turn = { prompt: Prompt; start: number; end?: number };
/**
 * Handed work is one dispatch per hand-over: a session can hand main several pieces of work from one owner message, so that message's
 * id (`replyTo`, kept as the place the answer belongs to) does not tell them apart. A hand-over stored before it carried an id has none.
 */
export const dispatchOf = (p: { from?: string; handback?: true; handedId?: string }): string | undefined => p.handedId;
/** What an answer settles: the hand-over for handed work, else the owner's message. */
export const settledKey = (p: { from?: string; handback?: true; handedId?: string; replyTo?: string }): string | undefined => (dispatchOf(p) ? `handed:${dispatchOf(p)}` : p.replyTo);
/** The same for the request a worker was spawned for, when the prompt itself is gone. */
export const linkKey = (l: WorkLink): string | undefined => (l.handedId ? `handed:${l.handedId}` : l.replyTo);
/** The hand-over labels a prompt carries through pending.json. */
export const labels = (p: { from?: string; handback?: true; handedId?: string; quiet?: true; bookkeeping?: true; fallback?: string; run?: RunLabel }) => ({ ...(p.bookkeeping ? { bookkeeping: true as const } : {}), ...(p.from ? { from: p.from } : {}), ...(p.handback ? { handback: true as const } : {}), ...(p.handedId ? { handedId: p.handedId } : {}), ...(p.quiet ? { quiet: true as const } : {}), ...(p.fallback ? { fallback: p.fallback } : {}), ...(p.run ? { run: p.run } : {}) });

export type PromptDeps = {
	/** Keeps the answer of a quiet check (a plain one that does not begin with [ask] or [fail]) as one worklog line; it is posted nowhere else and notifies no one. */
	quietNote?: (target: string, text: string) => void;
	/** The note that asks the session to reword a final answer holding a word of the user's 금지 낱말 목록; undefined when the answer needs none or the session cannot take it now. */
	review?: (text: string, target?: string, askOnly?: boolean) => string | undefined;
	/** Starts a normal orchestrator turn with this prompt. */
	deliver: (text: string, owner?: boolean, deep?: boolean) => void;
	/** The conversation an answer with no label goes to (the session's own primary target); "web" when unset. */
	home?: string;
	/** Gives the answer to work another session handed over (`from`) back to that session instead of posting it. */
	handBack?: (from: string, text: string, replyTo?: string) => void;
	/** Steers a note into the running turn; false when no turn was running to take it. */
	steer: (text: string) => boolean | void;
	/** Is the orchestrator mid-turn (so a new message is steered)? */
	working: () => boolean;
	/** The running turn is the idle ping that keeps the prompt cache warm: a message is not steered into it. */
	keepalive?: () => boolean;
	/** The steered note for a new message. */
	note: (target: string, replyTo: string | undefined, text: string) => string;
	/** Is this prompt text a gateway note steered into a turn (not a new request)? */
	isNote: (text: string) => boolean;
	regenerated?: (text: string) => boolean; // a gateway nudge the silent-wait check (hub/waitcheck.ts) sends again while due: never replayed
	answering?: (text: string, replyTo: string | undefined) => void;
	inProcess?: () => boolean;
	/** The name the runtime calls a worker by (omp: what `agent://` takes), shown in notes in place of the hub's run key. */
	nameOf?: (id: string) => string;
	/** Posts a turn's final answer to the channel that asked; `run` / `sk`: the one schedule run it answers, `handed_id`: the handed text it answers, carried on the out event. */
	post: (target: string, text: string, replyTo?: string, opts?: { hushed?: true; run?: string; sk?: string; handed_id?: string }) => Promise<{ delivered: boolean }>;
	/** A gateway note in a conversation that answers nothing (the deferral acknowledgement must not settle the open prompt). */
	announce?: (target: string, text: string, worker?: string, force?: boolean) => void;
	interim?: (target: string, text: string) => void | Promise<boolean>;   // what a [later] turn wrote around the word: a message that answers nothing
	noAnswerNote?: () => string;   // what the owner is told when a turn ended without writing any text
	/** The background worker now running for a conversation (the oldest one), when it is already listed. */
	workFor?: (target: string) => { id: string; description: string } | undefined;
	/** The gateway note (one line) that points a new owner message at the worker already running for its conversation. */
	joinNote?: (worker: { id: string; description: string }) => string;
	/** Does this text already carry that note (a restart replay stored it with the prompt)? */
	hasJoinNote?: (text: string) => boolean;
	/** This session's background workers; read only at delivery and at turn end (bgwork.ts caches the store). */
	work?: () => WorkRow[];
	awaiting?: () => boolean;
	/** The note that keeps another conversation's running worker answer out of this prompt's conversation. */
	foreignNote?: (worker: WorkRow, target: string) => string;
	/** Does this text already carry that note (a restart replay stored it with the prompt)? */
	hasForeignNote?: (text: string) => boolean;
	/** The note that asks a conversation again because its worker's result was read in a turn for another conversation. */
	readElsewhereNote?: (worker: WorkRow, readIn: string) => string;
	/** The note that asks a request again because its worker's result was read in a turn that did not answer it. */
	readHereNote?: (id: string) => string;
	/** The note naming the send-approval cards that wait in this conversation (hub/approval-queue.ts pendingCardsNote), if any. */
	cardsNote?: (target: string) => string | undefined;
	/** Does this text already carry that note (a restart replay stored it with the prompt)? */
	hasCardsNote?: (text: string) => boolean;
	/** The gateway lines the asker of this session's cards still has to hear (hub/asker-notes.ts), taken once by the owner prompt that carries them. */
	askerNotes?: () => string | undefined;
	clearProgress: (target: string) => void;
	/** Writes the open prompts to disk. */
	persist: (open: Pending[]) => void;
	/** The worker links read from disk at start, and how they are written back (only when one changes). */
	links?: WorkLink[];
	persistLinks?: (links: WorkLink[]) => void;
	/** A finished worker's real report when OmO's delivered result is only its trailing housekeeping line (bgwork.ts reportOf). */
	report?: (id: string) => string | undefined;
	log: (message: string) => void;
	/** reply_to ids of messages answered before this process started (the outbox tail). */
	answered?: Iterable<string>;
	/** An answer to this message is on its way (sendlog.ts) and counts as answered. */
	pending?: (replyTo: string) => boolean;
	/** Owner messages from before this process started (the inbox tail), for an answer that has no prompt. */
	recent?: () => OwnerMessage[];
	/** Did the orchestrator answer in `target` after `at`? Settles stored prompts that carry no message id (written before web messages had one). */
	answeredSince?: (target: string, at: number, replyTo?: string) => boolean;
	/** These messages of `target` were answered by an answer that names another one of the burst. */
	settled?: (target: string, ids: string[]) => void;
	/** A turn ended and was settled (`text`: its prompt, none for a run no prompt of ours started); not one a provider error stopped before it answered (that request stays open). */
	turnEnded?: (text?: string) => void;
	/** What became of the turn of a prompt fired for schedule runs (its `run` label); `seen`: the answer went out as the owner's own exchange. */
	ran?: (run: RunLabel, outcome: RunOutcome, seen?: boolean) => void;
	/** Did these schedule runs already get their own outcome? Settles a stored run prompt on a restart, whatever else was answered in its conversation. */
	runSettled?: (run: RunLabel) => boolean;
};

// Near-identical answers: the first NEAR_CHARS letters and digits (lowercased, no spaces or punctuation) match, at least NEAR_MIN long.
export const NEAR_CHARS = 40;
export const NEAR_MIN = 20;
export const head = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "").slice(0, NEAR_CHARS);
export const MAX_PROMPTS = 200;
export const MAX_ANSWERED = 5000;
export const REPLAY_MAX_AGE_MS = 12 * 3600_000;
// How old an owner message may be to receive an answer that has no prompt of its own.
export const ORPHAN_MAX_AGE_MS = 30 * 60_000;
export const MAX_RECENT = 20;
// How long the same dotz_send text to the same conversation counts as a second copy of one post (2026-11-30: two identical calls in one model message, 14 ms apart, both posted).
export const RESEND_MS = 2 * 60_000;
/** Notes a text that already went to the owner (a dotz_send, a held early send): an answer with no prompt may not restate it. */
export const remember = (list: { target: string; text: string; at: number; orphan?: boolean }[], target: string, text: string, orphan?: boolean): void => {
	list.push({ target, text, at: Date.now(), ...(orphan ? { orphan: true } : {}) });
	if (list.length > MAX_RECENT) list.shift();
};
export const DEFER_MAX_AGE_MS = 3 * 3600_000;
// A restart waits for a deferred prompt this young (its worker dies with the orchestrator process); older ones do not block.
export const DEFER_BLOCKS_RESTART_MS = 60 * 60_000;
// Turns kept for tying a background worker to the turn that spawned it, and the clock rounding allowed after a turn's end.
export const MAX_TURNS = 200;
export const TURN_SLACK_MS = 1000;

export const CANCEL_NOTE_MS = 10 * 60_000;
// Links are kept a day (a request stays open at most DEFER_MAX_AGE_MS, a restart replay reads them up to REPLAY_MAX_AGE_MS).
export const LINK_MAX_AGE_MS = 24 * 3600_000;
export const MAX_LINKS = 300;
export const REPORT_NOTE_CHARS = 3000;
/** A replayed prompt's text: its stored join note may name a worker that finished long ago; it names one of its conversation still running, or goes. */
export const matchesPrompt = (p: Pick<Prompt, "replyTo" | "refs">, id: string): boolean => p.replyTo === id || p.refs?.includes(id) === true;

export type ReplyResolution = { replyTo?: string; correctedFrom?: string; reason?: "quoted" | "worker" };

type LinkState = {
	woke: Woke[];
	links: ReadonlyMap<string, WorkLink>;
	deferred: readonly Prompt[];
	tiedOpen: (l: WorkLink) => Prompt[];
	isAnswered: (id?: string) => boolean;
};

export function hasWokenFor(target: string, s: LinkState): boolean {
	for (const w of s.woke) {
		if (w.in || Date.now() - w.at > ORPHAN_MAX_AGE_MS) continue;
		const l = s.links.get(w.id), open = l ? s.tiedOpen(l)[0] : undefined;
		if (!l || l.delivered || l.cancelled || !sameConv(l.target, target) || open?.from || (!open && l.handedId && s.deferred.some(d => d.from && dispatchOf(d) === l.handedId))) continue;
		return true;
	}
	return false;
}

export function findResultFor(target: string, s: LinkState): string | undefined {
	for (const w of s.woke) {
		if (w.in || Date.now() - w.at > ORPHAN_MAX_AGE_MS) continue;
		const l = s.links.get(w.id), open = l ? s.tiedOpen(l)[0] : undefined;
		if (!l || l.delivered || l.cancelled || !sameConv(l.target, target) || open?.from || (!open && l.handedId && s.deferred.some(d => d.from && dispatchOf(d) === l.handedId))) continue;
		const id = open?.replyTo ?? (s.isAnswered(l.replyTo) ? undefined : l.replyTo);
		if (id) return id;
	}
	return undefined;
}

export function pickNextResult(s: LinkState & { work: readonly WorkRow[] }): WorkLink | undefined {
	const openWake = s.woke.findIndex(w => {
		if (w.in || Date.now() - w.at > ORPHAN_MAX_AGE_MS) return false;
		const l = s.links.get(w.id);
		return Boolean(l && !l.delivered && !l.cancelled && (s.tiedOpen(l).length > 0 || (!l.handedId && l.replyTo !== undefined && !s.isAnswered(l.replyTo))));
	});
	if (openWake >= 0) return s.links.get(s.woke.splice(openWake, 1)[0]!.id);
	for (let i = s.woke.findIndex(w => !w.in); i >= 0; i = s.woke.findIndex(w => !w.in)) {
		const w = s.woke.splice(i, 1)[0]!;
		const l = s.links.get(w.id);
		if (l && !l.delivered && Date.now() - w.at <= ORPHAN_MAX_AGE_MS) return l;
	}
	return s.work
		.filter(w => (w.status === "done" || w.status === "failed") && w.endedAt !== undefined)
		.sort((a, b) => a.endedAt! - b.endedAt!)
		.map(w => s.links.get(w.id))
		.find(l => l && !l.delivered && !l.read && s.tiedOpen(l).length > 0);
}

export function resolveSendReplyTo(
	target: string,
	replyTo: string | undefined,
	s: LinkState & {
		current?: Prompt;
		prompts: readonly Prompt[];
		openDeferred: readonly Prompt[];
		resultFor: (target: string) => string | undefined;
	},
): ReplyResolution {
	if (replyTo) {
		const openIn = [
			...(s.current && !s.current.done && !s.current.cancelled && !s.current.from && s.current.target && sameConv(s.current.target, target) ? [s.current] : []),
			...s.prompts.filter(p => !p.done && !p.cancelled && !p.from && p.target && sameConv(p.target, target)),
			...s.openDeferred.filter(d => !d.from && d.target && sameConv(d.target, target)),
		];
		for (const w of s.woke) {
			if (w.in || Date.now() - w.at > ORPHAN_MAX_AGE_MS) continue;
			const l = s.links.get(w.id);
			if (!l || l.delivered || l.cancelled || !sameConv(l.target, target)) continue;
			const hit: Prompt | undefined = s.tiedOpen(l).find(d => !d.from && d.quoted?.includes(replyTo) && d.replyTo && !s.isAnswered(d.replyTo));
			if (hit?.replyTo && hit.replyTo !== replyTo) return { replyTo: hit.replyTo, correctedFrom: replyTo, reason: "quoted" };
		}
		const rebound = openIn.findLast(p => p.quoted?.includes(replyTo) && p.replyTo && !s.isAnswered(p.replyTo))?.replyTo;
		if (rebound && rebound !== replyTo) return { replyTo: rebound, correctedFrom: replyTo, reason: "quoted" };
		return { replyTo };
	}
	if (!s.current) {
		const woken = s.resultFor(target);
		if (woken) return { replyTo: woken, reason: "worker" };
	}
	return {};
}

export const rejoin = (deps: PromptDeps, p: Pending): string => {
	const lines = p.text.split("\n");
	const at = lines.findIndex(l => deps.hasJoinNote?.(l));
	const worker = at >= 0 && p.target ? deps.workFor?.(p.target) : undefined;
	return at < 0 ? p.text : (worker && deps.joinNote ? lines.toSpliced(at, 1, deps.joinNote(worker)) : lines.toSpliced(at, lines[at + 1] === "" ? 2 : 1)).join("\n");
};
