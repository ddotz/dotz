// The hub's own mail summaries, wired to the real parts (hub/mail-summary.ts holds the logic): the model is hub/outlang.ts callModel at Sonnet 5.5 high
// (owner rule, never Haiku), the records are hub/mail.ts, and a finished summary reaches the open screens as a mail_unreplied broadcast (they reload the list).
import { log } from "./config.ts";
import { broadcast, historyEvents } from "./events.ts";
import { ledger, registerMailDeadline } from "./ledger.ts";
import { mailByKey, mailRecords, mailTarget, setMailSummary, storedBodyText, type MailRecord } from "./mail.ts";
import { replyExclusion, replyOf } from "./mail-state.ts";
import { createMailSummarizer } from "./mail-summary.ts";
import { callModel } from "./outlang.ts";
import { defaultForRole } from "./role-defaults.ts";

const ORIGINAL = /(?:^|\n)원문[ \t]*\n([\s\S]+)$/;

/** The 원문 an earlier post left in the inbox log: the mail's newest event that carries one. */
const loggedBody = (key: string): string | undefined => {
	for (const e of historyEvents(mailTarget(key), 20).reverse()) {
		const m = ORIGINAL.exec(String(e.text ?? ""));
		if (m?.[1]?.trim()) return m[1];
	}
	return undefined;
};
const bodyOf = (r: MailRecord): string | undefined => storedBodyText(r.key) ?? loggedBody(r.key);

/** Inspects a recorded incoming mail for an actionable deadline and registers it in the ledger once. */
export function registerMailDeadlineForKey(key: string, summaryOverride?: string): boolean {
	const r = mailByKey(key);
	if (!r || r.dir === "out") return false;
	const st = replyOf(r);
	if (st === "skipped" || st === "fyi" || st === "replied") return false;
	if (replyExclusion({ source: r.source, account: r.account, from: r.from, to: r.to, cc: r.cc, subject: r.subject, text: summaryOverride ?? r.summary ?? r.preview ?? "", list: r.list })) return false;
	const refMs = Date.parse(r.at);
	const res = registerMailDeadline(ledger, { key: r.key, subject: r.subject, summary: summaryOverride ?? r.summary, todo: r.todo, refDate: new Date(Number.isFinite(refMs) ? refMs : Date.now()) });
	if (res.added) log(`ledger: auto-registered mail deadline ${r.key} -> ${res.item.due} (${res.item.what})`);
	return res.added;
}

export const mailSummarizer = createMailSummarizer({
	model: async (system, text) => (await callModel(system, text, { model: defaultForRole("summary"), timeoutMs: 120_000 })).text,
	get: mailByKey,
	store: setMailSummary,
	changed: key => broadcast({ kind: "mail_unreplied", target: mailTarget(key) }),
	onSummary: (r, summary) => void registerMailDeadlineForKey(r.key, summary),
	bodyOf,
	log,
});

/** At start: the newest 30 mails with a placeholder or empty summary and a body to read get one (gateway start-up, once). */
export function backfillMailSummaries(): void {
	const n = mailSummarizer.backfill(mailRecords(), 30);
	if (n) log(`mail: ${n} mails queued for a hub summary`);
}
