// The deadline tick of the owner's ledger (hub/ledger.ts), no model call: every few minutes the open items are looked at once, and what is due is told in ONE
// message. The day before a due date it is told once from 18:00; its due morning is told by the doctor's morning pass (hub/doctor.ts); an item whose morning
// was missed (the gateway was down) is told once as late on the first tick after the morning time. Nothing is sent from 22:00 until the morning time.
// A mark is saved only after the send reports delivered, so a failed send tries again at the next tick and a restart never tells twice.
import { createHash } from "node:crypto";
import { msg } from "./i18n.ts";
import { type Ledger, type LedgerItem, type LedgerNoticeItem, type LedgerNoticePayload, localDate } from "./ledger.ts";
export type { LedgerNoticeItem, LedgerNoticePayload } from "./ledger.ts";
import { MIN_EVERY_MINUTES } from "./schedule.ts";
import { trackTimer } from "./shutdown.ts";

const BEFORE_FROM = 18 * 60;
const QUIET_FROM = 22 * 60;
const MORNING_GRACE_MIN = 10;

export type StalledEntry = { key: string; project?: string; line: string; days: number };
export type LedgerSendMeta = { key: string; ledger: LedgerNoticePayload };
export type MorningSentFilter = { stalledKeys?: readonly string[]; waitingSent?: boolean };
export type MorningExtra = {
	text: string;
	digest: string;
	key: string;
	ledger: LedgerNoticePayload;
	stalledKeys: string[];
	hasWaiting: boolean;
	commit: () => void;
};

export type Send = (text: string, project?: string, meta?: LedgerSendMeta) => Promise<{ delivered: boolean; reason?: string } | void> | { delivered: boolean; reason?: string } | void;
export type TickDeps = { store: Ledger; now: () => number; /** The morning time, "HH:MM". */ morning: () => string; send: Send; log: (line: string) => void };

const minutesOf = (ms: number): number => {
	const d = new Date(ms);
	return d.getHours() * 60 + d.getMinutes();
};
const morningMs = (now: number, hhmm: string): number => {
	const [h = 0, m = 0] = hhmm.split(":").map(Number);
	return new Date(now).setHours(h, m, 0, 0);
};

/**
 * What the tick at `now` tells: `before` = open items due tomorrow, from 18:00, not told before; `late` = open items due today or earlier whose morning pass
 * was missed (they existed at the morning time, and the grace after it is over) and were not told that morning. Both empty in the quiet hours.
 */
export function dueNotices(items: LedgerItem[], now: number, opts: { morning: string }): { before: LedgerItem[]; late: LedgerItem[] } {
	const t = minutesOf(now), at = morningMs(now, opts.morning);
	if (t >= QUIET_FROM || now < at) return { before: [], late: [] };
	const today = localDate(now), tomorrow = localDate(now, 1), open = items.filter(x => x.state === "open" && x.due);
	return {
		before: t >= BEFORE_FROM ? open.filter(x => x.due === tomorrow && !x.told?.before) : [],
		late: now >= at + MORNING_GRACE_MIN * 60_000 ? open.filter(x => x.due! <= today && !x.told?.morning && Date.parse(x.created) <= at) : [],
	};
}

const lines = (items: LedgerItem[]): string[] => items.map(x => msg().ledger.item(x.what, x.next));
/** The project the message goes to: the one all items belong to, else none (the main conversation). */
const projectOf = (items: LedgerItem[]): string | undefined => {
	const projects = new Set(items.map(x => x.source.project));
	return projects.size === 1 ? [...projects][0] : undefined;
};

const ledgerNoticeItems = (items: LedgerItem[], kind: "due" | "overdue" | "tomorrow"): LedgerNoticeItem[] =>
	items.map(x => ({
		kind,
		id: x.id,
		title: x.what,
		...(x.next ? { next: x.next } : {}),
		...(x.due ? { due: x.due } : {}),
		...(x.source.project ? { project: x.source.project } : {}),
	}));

const stalledIdOf = (s: string | StalledEntry): string => (typeof s === "string" ? s : `${s.key}|${s.line}`);
const stalledLineOf = (s: string | StalledEntry): string => (typeof s === "string" ? s : msg().ledger.stalled(s.project, s.line, s.days));
const digestOf = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 16);

export function morningExtra(
	store: Ledger,
	waiting: () => number,
	now: number,
	stalled: () => (string | StalledEntry)[] = () => [],
	sentToday?: MorningSentFilter,
): MorningExtra | undefined {
	const today = localDate(now), open = store.list().filter(x => x.state === "open" && x.due && !x.told?.morning);
	const dueToday = open.filter(x => x.due === today), overdue = open.filter(x => x.due! < today);
	const seenStalled = new Set(sentToday?.stalledKeys ?? []);
	const stuckEntries = stalled().filter(s => !seenStalled.has(stalledIdOf(s)));
	const n = sentToday?.waitingSent ? 0 : waiting();
	if (!dueToday.length && !overdue.length && !n && !stuckEntries.length) return undefined;
	const text = msg().ledger.morning(lines(dueToday), lines(overdue), n, stuckEntries.map(stalledLineOf));
	const items: LedgerNoticeItem[] = [
		...ledgerNoticeItems(dueToday, "due"),
		...ledgerNoticeItems(overdue, "overdue"),
		...stuckEntries.map((s): LedgerNoticeItem =>
			typeof s === "string"
				? { kind: "stalled", key: "", line: s.replace(/^- /, ""), days: 0 }
				: { kind: "stalled", key: s.key, ...(s.project ? { project: s.project } : {}), line: s.line, days: s.days },
		),
		...(n > 0 ? [{ kind: "waiting" as const, count: n }] : []),
	];
	return {
		text,
		digest: digestOf(text),
		key: `ledger:morning:${today}`,
		ledger: { date: today, items },
		stalledKeys: stuckEntries.map(stalledIdOf),
		hasWaiting: n > 0,
		commit: () => {
			if (dueToday.length || overdue.length) store.mark([...dueToday, ...overdue].map(x => x.id), ["before", "morning"]);
		},
	};
}

export async function runTick(d: TickDeps): Promise<void> {
	const { before, late } = dueNotices(d.store.list(), d.now(), { morning: d.morning() });
	if (!before.length && !late.length) return;
	const t = msg().ledger, today = localDate(d.now());
	const lateToday = late.filter(x => x.due === today), lateOverdue = late.filter(x => x.due! < today);
	const missed = late.length ? t.morning(lines(lateToday), lines(lateOverdue), 0) : "";
	const text = [before.length ? [t.tomorrow(before.length), ...lines(before)].join("\n") : "", missed].filter(Boolean).join("\n\n");
	const items: LedgerNoticeItem[] = [
		...ledgerNoticeItems(before, "tomorrow"),
		...ledgerNoticeItems(lateToday, "due"),
		...ledgerNoticeItems(lateOverdue, "overdue"),
	];
	const sent = await d.send(text, projectOf([...before, ...late]), { key: `ledger:tick:${today}`, ledger: { date: today, items } });
	if (sent && !sent.delivered) return d.log(`ledger: not delivered, tries again at the next tick (${sent.reason ?? "no reason given"})`);
	d.store.mark(before.map(x => x.id), ["before"]);
	d.store.mark(late.map(x => x.id), ["before", "morning"]);
	d.log(`ledger: told ${before.length} for tomorrow, ${late.length} late`);
}

/** Runs a tick now and then every MIN_EVERY_MINUTES minutes. */
export function startLedger(d: TickDeps): void {
	let running = false;
	const run = async () => {
		if (running) return;
		running = true;
		try {
			await runTick(d);
		} catch (e) {
			d.log(`ledger tick failed: ${e}`);
		} finally {
			running = false;
		}
	};
	const arm = () => trackTimer("ledger tick", setTimeout(() => void run().finally(arm), MIN_EVERY_MINUTES * 60_000));
	void run();
	arm();
}
