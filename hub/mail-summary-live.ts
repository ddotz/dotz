// The hub's own mail summaries, wired to the real parts (hub/mail-summary.ts holds the logic): the model is hub/outlang.ts callModel at Sonnet 5.5 high
// (owner rule, never Haiku), the records are hub/mail.ts, and a finished summary reaches the open screens as a mail_unreplied broadcast (they reload the list).
import { enqueueAmbientConversation, setDefaultAmbientLedger } from "./ambient-intake.ts";
import { DATA_DIR, log } from "./config.ts";
import { broadcast, historyEvents } from "./events.ts";
import { ledger, registerMailDeadline } from "./ledger.ts";
import { mailByKey, mailRecords, mailTarget, setMailSummary, storedBodyText, type MailRecord } from "./mail.ts";
import { replyExclusion, replyOf } from "./mail-state.ts";
import { createMailSummarizer, needsHubSummary } from "./mail-summary.ts";
import { out } from "./outbound.ts";
import { callModel, lookupModel } from "./outlang.ts";
import { defaultForRole } from "./role-defaults.ts";

const ORIGINAL = /(?:^|\n)원문[ \t]*\n([\s\S]+)$/;
const backfillKeys = new Set<string>();

function existingMailLedger(ref: string | undefined) {
	if (!ref) return undefined;
	const bare = ref.replace(/^mail:/, "");
	return ledger.list().find(i => i.state === "open" && i.source.kind === "mail" && (i.source.ref === ref || i.source.ref === bare || i.source.ref === `mail:${bare}`));
}

if (process.env.NODE_ENV !== "test" && process.env.DOTZ_TEST_NO_DEPS !== "1") {
	setDefaultAmbientLedger({
		dataDir: DATA_DIR,
		ledgerItems: () => ledger.list(),
		addLedgerItem: item => {
			if (item.source.kind !== "mail") return { id: "", what: item.what };
			if (existingMailLedger(item.source.ref)) return { id: "", what: item.what };
			return ledger.add(item);
		},
		onLedgerAdded: item => {
			if (!item.id) return;
			void out("alert", `[할 일 자동 등록] ${item.what}${item.due ? ` (${item.due})` : ""}`, undefined, { source: "gateway", nk: "alert" }).catch(err =>
				log(`ambient ledger alert failed: ${err}`),
			);
		},
	});
}

/** The 원문 an earlier post left in the inbox log: the mail's newest event that carries one. */
const loggedBody = (key: string): string | undefined => {
	for (const e of historyEvents(mailTarget(key), 20).reverse()) {
		const m = ORIGINAL.exec(String(e.text ?? ""));
		if (m?.[1]?.trim()) return m[1];
	}
	return undefined;
};
const bodyOf = (r: MailRecord): string | undefined => storedBodyText(r.key) ?? loggedBody(r.key);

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

function triggerFullMailAmbient(r: MailRecord, summary: string, deadlineAlreadyAdded = false): void {
	if (r.dir === "out" || r.list || process.env.NODE_ENV === "test" || process.env.DOTZ_TEST_NO_DEPS === "1") return;
	if (replyExclusion({ source: r.source, account: r.account, from: r.from, to: r.to, cc: r.cc, subject: r.subject, text: summary || r.preview || "", list: r.list })) return;
	const fullBody = bodyOf(r);
	const combinedText = [summary, fullBody ? `원문\n${fullBody}` : ""].filter(Boolean).join("\n\n");
	if (!combinedText.trim()) return;
	void enqueueAmbientConversation({
		dataDir: DATA_DIR,
		signal: {
			kind: "mail",
			key: `mail:${r.key}`,
			subject: r.subject,
			from: r.from,
			text: combinedText,
			at: r.at,
			trust: "external",
			speaker: "other",
			skipTier1: false,
		},
		attachments: (r.attachments ?? []).filter(a => !a.inline),
		broadcast,
		onAlert: text => void out("alert", text, undefined, { source: "gateway", nk: "alert" }).catch(err => log(`mail ambient alert failed: ${err}`)),
		onLedgerAdded: item => {
			if (!item.id) return;
			void out("alert", `[할 일 자동 등록] ${item.what}${item.due ? ` (${item.due})` : ""}`, undefined, { source: "gateway", nk: "alert" }).catch(err => log(`mail ambient ledger alert failed: ${err}`));
		},
		ledgerItems: () => ledger.list(),
		addLedgerItem: item => {
			if (deadlineAlreadyAdded || existingMailLedger(r.key)) return { id: "", what: item.what };
			return ledger.add(item);
		},
		callModel: (system, prompt, o) => callModel(system, prompt, { model: lookupModel(), ...(o ?? {}) }),
		log: msg => log(`mail ${r.key} full-ambient: ${msg}`),
	});
}

export const mailSummarizer = createMailSummarizer({
	model: async (system, text) => (await callModel(system, text, { model: defaultForRole("summary"), timeoutMs: 120_000 })).text,
	get: mailByKey,
	store: setMailSummary,
	changed: key => broadcast({ kind: "mail_unreplied", target: mailTarget(key) }),
	onSummary: (r, summary) => {
		const fromBackfill = backfillKeys.delete(r.key);
		const deadlineAdded = registerMailDeadlineForKey(r.key, summary);
		if (!fromBackfill) triggerFullMailAmbient(r, summary, deadlineAdded);
	},
	bodyOf,
	log,
});

/** At start: the newest 30 mails with a placeholder or empty summary and a body to read get one (gateway start-up, once). */
export function backfillMailSummaries(): void {
	const todo = [...mailRecords()].filter(r => needsHubSummary(r) && bodyOf(r)?.trim()).sort((a, b) => b.at.localeCompare(a.at)).slice(0, 30);
	for (const r of todo) backfillKeys.add(r.key);
	const n = mailSummarizer.backfill(todo, 30);
	if (n) log(`mail: ${n} mails queued for a hub summary`);
}
