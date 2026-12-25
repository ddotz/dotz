// Mail reconcile: a mail that still waits (답장 필요 / 초안 있음, or a reply draft still pending) is checked against its real thread, read-only
// through zele or, for a plugin's source, through its `mailThread` hook, and becomes 답장함 when the owner answered it from somewhere dotz does not watch
// (Gmail, another script, his phone). hub/mail.ts syncMailStates learns that only from dotz's own zele watch; an install whose mail arrives from another watcher never would.
// A source no plugin reads is skipped and counted (`skipped`): it costs no read and no zele call, so it never takes a place from a mail that can be read.
//
// Idempotent and one-way: only mails that wait are read, a replied mail is never touched again (never un-reply), and the second run finds nothing
// new. The zele account is the mail's own (`MailRecord.account`); with no account recorded the install's single zele account is used, and with
// several accounts the mail is skipped and counted as not checked, never guessed. Everything outside (zele, the stores) is injected.
import type { MailRecord } from "./mail.ts";
import { addressKey, isOwnAddress } from "./mail-state.ts";
import { mapLimit } from "./map-limit.ts";
import type { MailThreadMessage, MailThreadRequest } from "./plugins.ts";
import { addressesOf } from "./reply-draft.ts";
import { parseThread, threadDate } from "./zele.ts";

export type ReconcileResult = { checked: number; replied: number; notChecked: number; skipped: number; skippedBySource: Record<string, number> };

/** The one line a round is logged as, or undefined when the round had nothing to say; skipped mails are named once per source, not per mail. */
export function reconcileSummary(r: ReconcileResult): string | undefined {
	if (!r.checked && !r.notChecked && !r.skipped) return undefined;
	const base = `mail reconcile: ${r.checked} threads checked, ${r.replied} answered elsewhere, ${r.notChecked} not checked`;
	if (!r.skipped) return base;
	return `${base}, ${r.skipped} skipped because no plugin reads the source (${Object.entries(r.skippedBySource).map(([source, n]) => `${source} ${n}`).join(", ")})`;
}
export type ReconcileMail = Pick<MailRecord, "key" | "source" | "id" | "at"> & Partial<Pick<MailRecord, "account" | "dir" | "reply" | "sentAt">>;
export type OpenReconcileDraft = { id: string; ref: string; kind: string; source: string; mailId: string; compose?: boolean; account?: string; to: string; cc?: string[]; subject?: string; created: string; status: string };
export type ReconcileDeps = {
	mails: () => readonly ReconcileMail[];
	/** The mail keys that have a reply draft waiting (pending or held). */
	draftRefs: () => ReadonlySet<string>;
	/** The accounts zele holds (`zele whoami`). */
	accounts: () => Promise<string[]>;
	/** `zele mail read <thread> --account <account>`: the text of the thread. Read-only. */
	read: (threadId: string, account: string) => Promise<string>;
	/** The owner's addresses, given the zele accounts (hub/mail-state.ts ownAddresses). */
	own: (accounts: readonly string[]) => ReadonlySet<string>;
	/** The thread of a plugin's mail, oldest first (hub/plugins.ts pluginMailThread); undefined = no plugin reads that source, a throw = it could not. Read-only. */
	pluginThread: (mail: MailThreadRequest) => Promise<MailThreadMessage[] | undefined>;
	/** The owner's addresses for a plugin's source (hub/mail-state.ts ownAddressesFor). */
	ownOf: (source: string) => ReadonlySet<string>;
	/** The mail is 답장함 (hub/mail.ts setMailReply "sent"); true when the mail is known. */
	markReplied: (key: string, at: string) => boolean;
	/** Closes the mail's waiting reply drafts as answered (reply-drafts store answerDrafts); returns their ids. */
	answerDrafts: (key: string, opts?: { at?: string; how?: "external" | "new-mail" }) => string[];
	/** Waiting mail drafts for the fast open-draft reconcile tick (pending or held). */
	openDrafts?: () => readonly OpenReconcileDraft[];
	/** Closes a single waiting draft by id when answered externally. */
	answerDraftById?: (id: string, opts?: { at?: string; how?: "external" | "new-mail" }) => boolean;
	/** Checks an open compose or unplugin'd mail draft against local/channel sent history. */
	checkExternalDraft?: (d: OpenReconcileDraft, webmailCache?: Map<string, Promise<{ id: string; to?: string; subject: string; time: string }[]>>) => Promise<{ at?: string } | undefined>;
	/** Notifies listeners (e.g. reply SSE + notice settleSoon) when drafts close as answered. */
	onDraftsClosed?: (ids: readonly string[]) => void;
	now?: () => number;
};

// When each mail was last looked at (this process): the oldest-looked-at goes first, so a limit per round still reaches every waiting mail.
const lastLooked = new Map<string, number>();
export const resetReconcile = (): void => lastLooked.clear();

// The record's `at` can be later than the message it stands for (it is when dotz saw it), so a message a few minutes after `at` still counts as the incoming one.
const SLACK_MS = 5 * 60_000;
type Thread = { messages: readonly MailThreadMessage[]; own: ReadonlySet<string> };
const waits = (r: ReconcileMail, drafts: ReadonlySet<string>) => r.reply === "needs" || r.reply === "draft" || drafts.has(r.key);

/**
 * The owner's answer in a thread, if any: the incoming message is the newest message that is not the owner's (and not newer than the record), and
 * an owner's message after it is the answer. Returns when it was sent (ISO) or "" when the date cannot be read; undefined = not answered.
 */
export function answerIn(messages: readonly MailThreadMessage[], own: ReadonlySet<string>, at: string, now: number = Date.now()): string | undefined {
	const base = Date.parse(at);
	if (Number.isNaN(base)) return undefined;
	const limit = base + SLACK_MS;
	let incoming = -1;
	messages.forEach((m, i) => {
		const t = threadDate(m.date, now);
		if (!isOwnAddress(m.from, own) && (Number.isNaN(t) || t <= limit)) incoming = i;
	});
	if (incoming < 0) return undefined;
	const after = messages.slice(incoming + 1);
	const replyIdx = after.findLastIndex(m => isOwnAddress(m.from, own));
	if (replyIdx < 0) return undefined;
	if (after.slice(replyIdx + 1).some(m => !isOwnAddress(m.from, own))) return undefined;
	const reply = after[replyIdx]!;
	const t = threadDate(reply.date, now);
	return Number.isNaN(t) ? "" : new Date(t).toISOString();
}

/**
 * Whether a thread read right before a send has moved on from the mail a draft answers (`at`: when that mail came or the draft was made): the owner
 * answered it, or the sender wrote again after it. undefined = nothing moved.
 */
export function movedOn(messages: readonly MailThreadMessage[], own: ReadonlySet<string>, at: string, now: number = Date.now()): "answered" | "newer" | undefined {
	if (answerIn(messages, own, at, now) !== undefined) return "answered";
	const createdAt = Date.parse(at);
	if (Number.isNaN(createdAt)) return undefined;
	return messages.some(m => !isOwnAddress(m.from, own) && threadDate(m.date, now) > createdAt) ? "newer" : undefined;
}

const GMAIL_THREAD_ID = /^[0-9a-f]{12,24}(?:\.\d+)?$/i;
export const isGmailThreadId = (id: string): boolean => GMAIL_THREAD_ID.test(id.trim());
export const stripGmailThreadId = (id: string): string => id.trim().replace(/\.\d+$/, "");

/** Finds the single zele account matching an address in `to` (or undefined when none or several match). */
export function addressedZeleAccount(to: string | undefined, known: readonly string[]): string | undefined {
	if (!to?.trim() || !known.length) return undefined;
	const rcpts = new Set(addressesOf(to).map(addressKey).filter(Boolean));
	if (!rcpts.size) return undefined;
	const hits = known.filter(a => rcpts.has(addressKey(a)));
	return hits.length === 1 ? hits[0] : undefined;
}

/**
 * Fallback reader for category mail sources (`general`, `score`, `work`, ...) backed by Gmail thread IDs (`<hex>` or `<hex>.<count>`)
 * when no external plugin implements `mailThread`. Never guesses across multiple accounts.
 */
export async function zeleCategoryThread(
	mail: MailThreadRequest & { to?: string },
	deps: {
		accounts: () => Promise<string[]>;
		read: (threadId: string, account: string) => Promise<string>;
		appAccount?: (source: string) => string | undefined;
		isWebmail?: (source: string) => boolean;
	},
): Promise<MailThreadMessage[] | undefined> {
	if (mail.source === "zele" || deps.isWebmail?.(mail.source) || !isGmailThreadId(mail.id)) return undefined;
	const known = await deps.accounts().catch(() => [] as string[]);
	if (!known.length) return undefined;
	const configured = mail.account?.trim() || deps.appAccount?.(mail.source)?.trim();
	const account = (configured && known.find(a => addressKey(a) === addressKey(configured)))
		|| configured
		|| (known.length === 1 ? known[0] : addressedZeleAccount(mail.to, known));
	if (!account) throw Object.assign(new Error("no account to read it with"), { perMail: true });
	return parseThread(await deps.read(stripGmailThreadId(mail.id), account));
}

/** One round: reads at most `limit` waiting mails (oldest looked-at first) and closes the ones the owner answered. */
export async function reconcileMails(deps: ReconcileDeps, opts: { limit: number; onlyKeys?: ReadonlySet<string> }): Promise<ReconcileResult> {
	const now = deps.now ?? Date.now;
	const result: ReconcileResult = { checked: 0, replied: 0, notChecked: 0, skipped: 0, skippedBySource: {} };
	const drafts = deps.draftRefs();
	const all = deps.mails().filter(r => r.dir !== "out" && (!opts.onlyKeys || opts.onlyKeys.has(r.key)));
	const closedIds: string[] = [];
	// A mail already 답장함 whose reply draft still waits (it was answered some other way): the draft is closed, no thread to read.
	for (const r of all) if (r.reply === "replied" && drafts.has(r.key)) closedIds.push(...deps.answerDrafts(r.key, { at: r.sentAt ?? "", how: "external" }));
	const waiting = all
		.filter(r => r.reply !== "replied" && waits(r, drafts))
		.sort((a, b) => (lastLooked.get(a.key) ?? 0) - (lastLooked.get(b.key) ?? 0) || a.at.localeCompare(b.at));

	let accounts: Promise<string[]> | undefined;
	const zeleThread = async (r: ReconcileMail): Promise<Thread> => {
		const known = await (accounts ??= deps.accounts().catch(() => [] as string[]));
		const own = deps.own(known);
		// The mail's own account; the install's only account when the record has none; several accounts and no record of which = not guessed.
		const account = r.account?.trim() || (known.length === 1 ? known[0] : undefined);
		if (!account || !own.size) throw new Error("no account to read it with");
		return { messages: parseThread(await deps.read(r.id, account)), own };
	};
	const pluginThread = async (r: ReconcileMail): Promise<Thread | undefined> => {
		const messages = await deps.pluginThread({ source: r.source, id: r.id, account: r.account });
		if (!messages) return undefined;
		const own = deps.ownOf(r.source);
		if (!own.size) throw new Error("no address known as the owner's");
		return { messages, own };
	};

	const noPlugin = new Set<string>(); // sources found unread this round: each costs one question, not one per mail
	const failing = new Set<string>(); // plugin sources that failed this round: a mailbox that hangs costs one wait, the mail it failed on goes last next round
	const probed = new Set<string>(); // plugin sources already confirmed readable this round
	const probing = new Map<string, Promise<void>>();
	const skip = (source: string) => {
		result.skipped++;
		result.skippedBySource[source] = (result.skippedBySource[source] ?? 0) + 1;
	};
	let claimed = 0;
	let nextIdx = 0;
	const RECONCILE_CONCURRENCY = 3;
	const worker = async (): Promise<void> => {
		while (true) {
			if (nextIdx >= waiting.length) return;
			const r = waiting[nextIdx++]!;
			if (r.source !== "zele" && probing.has(r.source)) await probing.get(r.source);
			if (noPlugin.has(r.source)) {
				skip(r.source);
				continue;
			}
			if (failing.has(r.source)) {
				result.notChecked++;
				continue;
			}
			while (claimed >= opts.limit && probing.size > 0) await Promise.race(probing.values());
			if (claimed >= opts.limit) continue;
			if (r.source !== "zele" && !probed.has(r.source) && probing.has(r.source)) {
				await probing.get(r.source);
				if (noPlugin.has(r.source)) { skip(r.source); continue; }
				if (failing.has(r.source)) { result.notChecked++; continue; }
				if (claimed >= opts.limit) continue;
			}
			claimed++;
			let doneProbe: (() => void) | undefined;
			if (r.source !== "zele" && !probed.has(r.source)) {
				probing.set(r.source, new Promise<void>(res => { doneProbe = res; }));
			}
			lastLooked.set(r.key, now());
			let thread: Thread | undefined;
			let at: string | undefined;
			try {
				thread = await (r.source === "zele" ? zeleThread(r) : pluginThread(r));
				if (thread) at = answerIn(thread.messages, thread.own, r.at, now());
			} catch (err) {
				// Unreadable thread or failing plugin is counted as notChecked; source-wide failures halt the source for this round.
				result.notChecked++;
				if (r.source !== "zele" && !(err as { perMail?: boolean })?.perMail) failing.add(r.source);
				if (doneProbe) { probing.delete(r.source); doneProbe(); }
				continue;
			}
			if (!thread) {
				noPlugin.add(r.source);
				skip(r.source);
				claimed--;
				if (doneProbe) { probing.delete(r.source); doneProbe(); }
				continue;
			}
			if (r.source !== "zele") probed.add(r.source);
			if (doneProbe) { probing.delete(r.source); doneProbe(); }
			result.checked++;
			if (at === undefined) continue;
			const repliedAt = at || new Date(now()).toISOString();
			if (deps.markReplied(r.key, repliedAt)) result.replied++;
			closedIds.push(...deps.answerDrafts(r.key, { at: repliedAt, how: "external" }));
		}
	};
	if (waiting.length) await mapLimit(Array.from({ length: Math.min(RECONCILE_CONCURRENCY, waiting.length) }), RECONCILE_CONCURRENCY, worker);
	if (closedIds.length) deps.onDraftsClosed?.([...new Set(closedIds)]);
	return result;
}

/** Fast reconcile for waiting (pending/held) mail drafts only: skips completely when no open mail drafts exist. */
export async function reconcileOpenDrafts(deps: ReconcileDeps, opts: { limit: number }): Promise<ReconcileResult> {
	const now = deps.now ?? Date.now;
	const open = (deps.openDrafts?.() ?? []).filter(d => d.kind === "mail" && (d.status === "pending" || d.status === "held"));
	if (!open.length) return { checked: 0, replied: 0, notChecked: 0, skipped: 0, skippedBySource: {} };
	const incomingRefs = new Set(open.filter(d => !d.compose).map(d => d.ref));
	const result = incomingRefs.size ? await reconcileMails(deps, { limit: opts.limit, onlyKeys: incomingRefs }) : { checked: 0, replied: 0, notChecked: 0, skipped: 0, skippedBySource: {} };
	if (deps.checkExternalDraft && opts.limit > result.checked) {
		const stillOpen = (deps.openDrafts?.() ?? []).filter(d => d.kind === "mail" && (d.status === "pending" || d.status === "held"));
		const targets = stillOpen.filter(d => d.compose || Boolean(result.skippedBySource[d.source])).slice(0, opts.limit - result.checked);
		const extraClosed: string[] = [];
		const webmailCache = new Map<string, Promise<{ id: string; to?: string; subject: string; time: string }[]>>();
		await mapLimit(targets, 3, async d => {
			try {
				const hit = await deps.checkExternalDraft!(d, webmailCache);
				result.checked++;
				if (!hit) return;
				const atIso = hit.at?.trim() ? hit.at : new Date(now()).toISOString();
				if (deps.answerDraftById?.(d.id, { at: atIso, how: "external" })) {
					extraClosed.push(d.id);
					if (!d.compose) deps.markReplied(d.ref, atIso);
					result.replied++;
				}
			} catch {
				result.notChecked++;
			}
		});
		if (extraClosed.length) deps.onDraftsClosed?.(extraClosed);
	}
	return result;
}

/** Lightweight open-draft reconciler: runs at most once per `everyMs`, only when open mail drafts exist. */
export function createOpenDraftReconciler(deps: ReconcileDeps, opts: { perRun: number; everyMs: number }) {
	let last = 0;
	let busy: Promise<ReconcileResult> | undefined;
	const run = (limit: number): Promise<ReconcileResult> => (busy ??= reconcileOpenDrafts(deps, { limit }).finally(() => void (busy = undefined)));
	return {
		run,
		async tick(at: number = (deps.now ?? Date.now)()): Promise<ReconcileResult | undefined> {
			if (busy || at - last < opts.everyMs) return undefined;
			const hasOpen = (deps.openDrafts?.() ?? []).some(d => d.kind === "mail" && (d.status === "pending" || d.status === "held"));
			if (!hasOpen) return undefined;
			last = at;
			return run(opts.perRun);
		},
	};
}

/** The round on a timer and on demand: `tick` runs at most once per `everyMs` with `perRun` mails; `run` is the owner's own request. One round at a time. */
export function createReconciler(deps: ReconcileDeps, opts: { perRun: number; everyMs: number }) {
	let last = 0;
	let busy: Promise<ReconcileResult> | undefined;
	const run = (limit: number): Promise<ReconcileResult> => (busy ??= reconcileMails(deps, { limit }).finally(() => void (busy = undefined)));
	return {
		run,
		/** Undefined when it is not due yet or a round is running. */
		async tick(at: number = (deps.now ?? Date.now)()): Promise<ReconcileResult | undefined> {
			if (busy || at - last < opts.everyMs) return undefined;
			last = at;
			return run(opts.perRun);
		},
	};
}
