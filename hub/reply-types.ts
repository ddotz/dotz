// The shared types of the one reply flow (docs: the reply unification design, sections 1.5, 1.7 and 1.9): kinds, the send state, the
// adapter every channel implements and the item every surface reads. Types only, no runtime code: every reply module imports from here,
// and this file imports only types (so it adds no edge to the import graph).
import type { SendJob } from "./approval-send.ts";

/** Why a send or an action did not go through. Every code has a class, a Korean and an English text and an auto policy in hub/reply-reasons.ts. */
export type ReasonCode =
	// surely not sent
	| "login_expired" | "offline" | "rate_limited" | "quota" | "rejected" | "recipient_invalid" | "recipient_not_on_mail" | "recipient_self" | "recipient_missing"
	| "subject_re" | "placeholder" | "forbidden_word" | "wording_rule" | "too_long" | "empty" | "attach_mismatch" | "attach_missing" | "attach_upload" | "file_pending" | "cannot_attach"
	| "account_needed" | "webmail_recipients" | "manual_only" | "mail_gone" | "mail_claim_unsent" | "stale" | "gone" | "original_gone" | "app_off" | "lease_held" | "lease_unknown"
	| "app_not_ready" | "input_busy" | "room_unknown" | "not_approved" | "changed" | "tool_before_send" | "config"
	// may have gone out
	| "net_cut" | "timeout" | "interrupted" | "server_error" | "press_unconfirmed" | "readback_mismatch" | "state_write" | "unknown"
	// not a send failure: an action was refused, or a revise failed
	| "already_sending" | "already_sent" | "not_pending" | "needs_resolve" | "revising" | "not_supported" | "owner_only" | "revise_failed" | "revise_limit" | "unreachable";

/** `text` is plain Korean; raw tool output never leaves hub.log. */
export type Reason = { code: ReasonCode; text: string };
export type SentHow = "owner" | "rule" | "retry" | "auto" | "confirmed" | "proved";
/** `failed` always means surely not sent; `unsure` always means it may have gone out. There is no third bucket. */
export type SendState =
	| { state: "undo"; at: number; until: number }
	| { state: "queued"; at: number; attempt: number; slow?: true }
	| { state: "sending"; at: number; attempt: number }
	| { state: "sent"; at: number; how: SentHow; today?: boolean }
	| { state: "failed"; at: number; reason: Reason; safeToAuto: boolean; attempts: number; auto?: { attempt: number; max: number; nextAt: number } }
	| { state: "unsure"; at: number; reason: Reason; attempts: number };

export type ReplyKind = "mail" | "webmail" | "comment" | "kakao" | "card";
export type Part = "reply" | "mail";
export type EditRecipients = { mode?: "reply" | "all"; to?: string[]; cc?: string[] };
export type EditFiles = { remove?: { at?: number; name: string; size?: number }[]; library?: string[]; uploads?: { path: string; name?: string; original?: string }[] };
export type EditPart = { part?: Part; text?: string; subject?: string };
export type EditBundle = { edits?: EditPart[]; recipients?: EditRecipients; files?: EditFiles };
/** For whom a lesson holds: the person the reply goes to, this channel (the kind of message, the app, room or mailbox), or every reply. */
/** `request`: the 자동 초안 규칙 (request kind) the draft answered, in the mail app that holds it, so the lesson reaches comment replies and mail drafts of that kind alike. */
export type LessonScope = "recipient" | "channel" | "request" | "everywhere";
/** The 자동 초안 규칙 a draft answered: `app` the mail app instance holding it, `id` its rule id, `name` its badge. */
export type RequestKind = { app: string; id: string; name?: string };
/** A tone profile a lesson is written to: the app (a mail app instance, a comment source), its room or mailbox, and `to` the person it holds for (a mail address, a commenter's platform id). */
export type LessonKey = { app: string; room?: string; base?: string; to?: string };
/** What the one learning entry (features/reply-drafts/lib/learn.ts) takes from every source: `ref` the card or draft its result is shown on, `keys` the profiles of that draft (`recipient` only when it can hold for that person), `words` the owner's own words, `proposal` what the model suggests (`once`: only about this message; `kind`: a standing rule instead of a dated correction), `evidence` the previous draft and the change (the only texts a proposed wording pattern may quote). */
export type LearnInput = { source: "revise" | "edit" | "drop" | "chat"; ref: string; keys: { recipient?: LessonKey; channel: LessonKey; request?: RequestKind }; words: string; proposal?: { once?: boolean; scope?: LessonScope; forbid?: string[]; kind?: "rule" | "correction" }; evidence?: { draft: string; change: string } };
/** What a revise hands the entry: the source and ref are the hub's. */
export type Lesson = Pick<LearnInput, "keys" | "words" | "proposal" | "evidence">;
/** What the owner is told of one learned line (the card's `text`), and what he may flip: `scopes` are the scopes this draft can hold it for. */
export type Learnt = { ref: string; state: "remembered" | "once"; line: string; scope: LessonScope; scopeLabel: string; scopes: LessonScope[]; text: string };
export type LearnFlip = { scope: LessonScope } | { once: true } | { keep: true };
/** The lasting wording preference a sent edit shows (features/reply-drafts/lib/edit-lesson.ts lessonOfEdit, which hub/reply-mail.ts re-exports): the lesson and whether it holds everywhere, undefined for none. */
export type LessonOfEdit = (input: { before: string; after: string; received: string }, ask: (system: string, user: string) => Promise<string>) => Promise<{ lesson: string; everywhere: boolean } | undefined>;
export type Done = { ok: true } | { ok: false; reason: Reason };

/** The buttons the server gives a send that needs the owner (hub/reply-reasons.ts policyOf), so no surface holds per-channel failure logic. */
/** A file a draft carries: `digest` is the content fingerprint of a file the store holds locally (staged files), so a same-named swap is a new version. */
export type FileShown = { name: string; size?: string; digest?: string };

export type OwnerAction = "retry" | "resolve_sent" | "resolve_retry" | "open_channel" | "relogin" | "fix_recipient" | "pick_file" | "pick_account" | "redraft" | "drop" | "send_as_is" | "send" | "send-mail";

/** What every surface shows of one reply (GET /api/reply/queue, the `reply` event). */
export type ReplyItem = {
	item: string;
	ref: string;
	kind: ReplyKind;
	/** The app instance, for the head chip and the filter. */
	app: string;
	label: string;
	conv: string;
	notice?: string;
	at: number;
	/** sends: the ways 보내기 can go when a mail rides along (POST /api/reply/act send with part "reply" / "mail"); absent: one 보내기. */
	can: { send: boolean; revise: boolean; edit: boolean; drop: boolean; restore: boolean; skip?: boolean; sends?: ("send" | "send-main" | "send-mail")[] };
	draft: {
		state: "pending" | "dropped" | "stale" | "sent" | "closed";
		toLabel: string;
		to: string;
		cc?: string[];
		account?: string;
		accountHeld?: true;
		subject?: string;
		text: string;
		parts?: string[];
		sentParts?: number;
		mail?: { ref: string; to: string; account?: string; accountHeld?: true; subject?: string; text: string; attachments?: FileShown[]; attachIssues?: string[] };
		attachments?: FileShown[];
		/** A pending mail draft whose words and files disagree (flow.ts draftAttachIssues): the card's `첨부 확인` line, and its 보내기 asks first. No part of the hash. */
		attachIssues?: string[];
		notes?: string[];
		decide?: string[];
		model?: string;
		rule?: string;
		replaces?: { ref: string; text: string };
		edited?: true;
		revising?: true;
		/** The approvalHash of this version (hub/approval-send.ts): a send act carries it back, and a different one is refused `changed`. */
		hash?: string;
		/** What the owner's last lesson on this card did (remembered or once) and the scopes he can flip it to; no part of the hash. */
		learned?: Pick<Learnt, "state" | "text" | "scope" | "scopes">;
	};
	original?: { who: string; text: string; at?: number; subject?: string; post?: string; cut?: true };
	/** Absent: it waits for the owner. */
	send?: SendState & { actions: OwnerAction[] };
	back?: { at: number; cause: "restart" };
	/** CM-13: the same person was already answered the other way (a comment reply posted to a mail's sender, or a mail reply sent to a commenter), and when, if known. Shown only; no part of the approvalHash. */
	answeredElsewhere?: { via: "comment" | "mail"; at?: number };
	/** One plain line for the tag: a failure reason, or why a rule did not send it. */
	why?: string;
};
/** What an adapter knows of a draft: the item without the send, which the ledger adds. `sent`: when and how it went out, read from the store
 * (the ledger's record is in memory only); it shows as the item's send when the ledger has none, and is no part of its approvalHash. */
export type DraftView = Omit<ReplyItem, "send" | "back"> & {
	sent?: { at: number; how: SentHow };
	mailLeft?: true;
};

/** How one send ended, said by the place that knows (an in-process runner, or a CLI's `DOTZ_SEND` line). `detail`: the place's own answer (masked,
 * bounded), for hub.log and the send queue's record only. */
export type SendOutcome =
	| { sent: "yes"; /** The send command exited 5: the mail went out, the command's own cleanup after it failed (hub/approval-send.ts outcomeOf). */ cleanup?: true }
	| { sent: "no"; code: ReasonCode; vars?: Record<string, string | number>; detail?: string }
	| { sent: "maybe"; code: ReasonCode; detail?: string }
	| { sent: "partial"; done: number; total: number; code: ReasonCode; rest: "no" | "maybe" };

export type ReplyAdapter = {
	kind: ReplyKind;
	/** The current view of `ref`, or undefined when this store does not know it. */
	get(ref: string): Promise<DraftView | undefined>;
	/** Every pending draft, plus the ones sent since local midnight. */
	list(): Promise<DraftView[]>;
	/** Where a send of it queues (one lane sends one at a time). */
	target(ref: string, part?: Part): { kind: "mail" | "comment" | "kakao"; lane: string } | undefined;
	/** In-process sender. Absent: the queue spawns the kind's CLI (hub/approval-send.ts sendArgv). */
	run?(job: SendJob): Promise<SendOutcome>;
	/** An approved send of this kind turned out sent (its run's outcome, a boot or a later check that found it sent, the owner's 나갔어요, a proof): what the owner's own edit of the sent draft teaches is learned here, in the background (design 3.4). Safe to call any number of times: the draft's `editLearned` mark, claimed in its store before the model call, lets one call in any process learn it. `part`: the one part of a reply + mail card that send carried; absent, the whole card. Never throws. */
	learnSent?(ref: string, part?: Part): void;
	/** Model rewrite: stores the new draft with `replaces`, marks the old one stale. Records no learning itself. */
	revise(ref: string, change: string, part?: Part, opts?: { noMail?: boolean }): Promise<{ ok: true; ref: string; replaces: string; lesson?: Lesson } | { ok: false; reason: Reason }>;
	/** The owner's text (and a mail's subject), saved as it is under the same ref. Refuses when the owner-text lint fails. */
	edit(ref: string, text: string, part?: Part, subject?: string): Promise<{ ok: true } | { ok: false; reason: Reason; lint?: string[] }>;
	/** Atomic save of text/subject edits, recipients and/or file changes in one validated transaction. */
	editBundle?(ref: string, bundle: EditBundle): Promise<{ ok: true } | { ok: false; reason: Reason; lint?: string[]; status?: number }>;
	/** `reason`: what the owner wrote with 보내지 않기, which a kind may learn from (a mail: a correction of its tone). `part: "mail"` drops only a riding mail. */
	drop(ref: string, reason?: string, part?: Part): Promise<Done>;
	restore(ref: string): Promise<Done>;
	skip?(ref: string, on: boolean): Promise<Done>;
	/** The owner says it went out: closed as sent, nothing is sent. */
	markSent(ref: string): Promise<Done>;
	/** Proof read back from the channel for an unsure send. It can say "sent", never "not sent". */
	prove?(ref: string): Promise<"sent" | "unknown">;
	/** Code repair before an auto retry (a background re-login). */
	repair?(ref: string, code: ReasonCode): Promise<"fixed" | "needs_owner" | "failed">;
	/** The card text for a conversation or Discord, built from the store, never by patching an old card. */
	ask(ref: string, headline?: string): Promise<string | undefined>;
	/** "<question> (<ref>)": what a pick is recorded under. */
	question(ref: string): string;
};
