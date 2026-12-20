// Mail and calendar through zele (Gmail API, IMAP/SMTP, Google Calendar with long-lived tokens, so nothing depends on a
// browser login), ported from the earlier secretary's zele-watch.ts. The gateway polls; calendar notices go straight to the alert
// channel with no model call, new mail becomes a mail conversation (hub/mail.ts postMail: web only; a thread in the mail
// channel too when the owner turned on 디스코드에도 올리기 in the mail app settings) and wakes the orchestrator there, and the
// morning brief is one orchestrator turn in chat. First run only records what exists, so old mail is never replayed.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { cfg, DATA_DIR, DEFAULTS, log, writeAtomic } from "./config.ts";
import { ledger, type LedgerItem } from "./ledger.ts";
import { mailRecords, type MailRecord } from "./mail.ts";
import { isOwnAddress, ownAddresses, replyOf, setOwnAddresses } from "./mail-state.ts";
import { shownSummary } from "./mail-summary.ts";
import { mapLimit } from "./map-limit.ts";
import { runLimited } from "./run-limited.ts";

type Item = Record<string, string | number | undefined>;
type Seen = { summary: string; start: string; end: string; calendar?: string; account?: string; missingSince?: number };
/** The newest message of a thread the watch has seen: its stamp (stampOf), whether it is the owner's own, and when it was noted (for the cap). */
type ThreadSeen = { n: string; own: boolean; at: number };
// `mail` holds the thread ids the older watch kept; `threads` replaces it and tells a new message in a thread that is already known.
type State = { seeded: boolean; mail: string[]; threads: Record<string, ThreadSeen>; events: Record<string, Seen>; soon: string[]; briefDate: string; /** The watched accounts this state was recorded for (lowercased, sorted, comma-joined); missing or "" = all of them. */ watch?: string; lastCalendarDay?: string };
/** `message` names the newest message of the thread (stampOf): one value per message, so the hub can tell a repeat from an answer. */
export type NewMail = { id: string; message: string; account: string; from: string; to: string; /** 참조 (the list output carries it as `cc` when the account's Gmail/IMAP output has one). */ cc?: string; subject: string; snippet: string };
type Hooks = {
	alert: (text: string) => void;
	calendar?: (text: string) => void;
	mail: (m: NewMail) => Promise<void>;
	/** A mail the owner wrote himself (its sender is one of his addresses): never a new mail, only a sign that the thread was answered. */
	sent?: (m: NewMail) => Promise<void>;
	/** The owner's accounts are known (startup, and again when they change): the stored mails are classified with them. */
	accounts?: (addresses: string[]) => void;
	/** Every thread this poll listed (inbox and sent folder, no extra zele call): `read` = no message of it is unread any more (read in Gmail,
	 *  another client or dotz), `replied` = its newest message is the owner's (he answered it, from dotz or anywhere else). Called once per poll. */
	states?: (items: { id: string; read?: boolean; unread?: boolean; replied?: boolean; starred?: boolean; trashed?: boolean; archived?: boolean }[]) => void | Promise<void>;
	brief: (text: string) => void;
};

const STATE = join(DATA_DIR, "zele-state.json");
const zcfg = cfg.zele ?? {};
const POLL_MS = Math.max(60, Number(zcfg.poll_sec ?? DEFAULTS.zele_poll_sec)) * 1000;
// With no account yet, look again after this long.
export const NO_ACCOUNT_RETRY_MS = 600_000;
// `zele.accounts` in config.json: the addresses dotz watches. Missing or empty = every account zele is logged in to. Read at start like its siblings.
// `zele.calendar_accounts`: the addresses the calendar is read from, when they differ from the mail ones (mail on an IMAP account, which has no
// calendar, and the calendar on a Google one). Missing or empty = the same accounts as mail.
const addresses = (v: unknown): string[] => (Array.isArray(v) ? v : []).filter((a): a is string => typeof a === "string").map(a => a.trim()).filter(Boolean);
const wanted = (): string[] => addresses(cfg.zele?.accounts);
const wantedCalendar = (): string[] => addresses(cfg.zele?.calendar_accounts);
const sameAddress = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
/** The logged-in accounts a non-empty list names (the CLI's own spelling), the listed addresses it is not logged into, and `none` = a list was set and nothing in it is logged in. */
export function resolveWatch(logged: readonly string[], list: readonly string[]): { watch: string[]; missing: string[]; none: boolean } {
	if (!list.length) return { watch: [], missing: [], none: false };
	const watch = logged.filter(a => list.some(w => sameAddress(w, a)));
	return { watch, missing: list.filter(w => !logged.some(a => sameAddress(a, w))), none: !watch.length };
}
let watching: string[] = [];
let calendarWatching: string[] = [];
/** The accounts every list call is limited to; empty = no limit. With a list set it is never empty-as-all: before start resolves it, the listed addresses stand in. */
export const watchList = (): string[] => {
	const list = wanted();
	return list.length ? (watching.length ? watching : list) : [];
};
/** The accounts `zele.calendar_accounts` names, resolved at start (as listed before); empty when it is not set. */
const calendarList = (): string[] => (calendarWatching.length ? calendarWatching : wantedCalendar());
const accountFlags = (accounts: readonly string[]): string[] => accounts.flatMap(a => ["--account", a]);
export const watchFlags = (): string[] => accountFlags(watchList());
const BRIEF_HOUR = Number(zcfg.brief_hour ?? DEFAULTS.zele_brief_hour);
let zeleBinCache: { at: number; ok: boolean } | undefined;
export const hasZeleBin = (): boolean => {
	const t = Date.now();
	if (zeleBinCache && t - zeleBinCache.at < 60_000) return zeleBinCache.ok;
	const ok = Boolean(Bun.which("zele"));
	zeleBinCache = { at: t, ok };
	return ok;
};
export const zeleState = (): "on" | "off" | "missing" => (zcfg.enabled === false ? "off" : hasZeleBin() ? "on" : "missing");
const MAIL_NOISE = [/coderabbitai\[bot\]/i, /^\s*[[(]광고[\])]/, /\[AntiSpam\]/i, /개인정보\s*이용\s*내역/i, /약관\s*(?:변경|개정)\s*안내/i, /수신\s*동의\s*여부/i, /mkt@/i, /no-?reply@.*(newsletter|marketing)/i, ...(zcfg.mail_noise ?? []).map(s => new RegExp(s, "i"))];
const isNoise = (m: Item) => MAIL_NOISE.some(r => r.test(String(m.from ?? "")) || r.test(String(m.subject ?? "")));
const isHoliday = (ev: Item) => String(ev.calendar ?? "").endsWith("@virtual") || /holiday/i.test(String(ev.calendar ?? ""));
const isAllDay = (ev: Item) => !/\d{1,2}:\d{2}/.test(String(ev.start ?? ""));

// zele prints times in the system locale: "10월 24일, 오전 11:00" here, "Oct 24, 11:00 AM" / "Oct 24 at 11:00 AM" in en-US.
// The owner reads "10/24 11:00" either way.
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
export const ko = (t: unknown) =>
	String(t ?? "")
		.replace(/(\d{1,2})월 (\d{1,2})일/g, "$1/$2")
		.replace(/(오전|오후) (\d{1,2}):(\d{2})/g, (_, ap, h, mm) => `${(Number(h) % 12) + (ap === "오후" ? 12 : 0)}:${mm}`)
		.replace(/\b([A-Z][a-z]{2}) (\d{1,2})\b/g, (m, mon, d) => (MONTHS.includes(mon) ? `${MONTHS.indexOf(mon) + 1}/${d}` : m))
		.replace(/(\d{1,2}):(\d{2})\s*([AP])M/g, (_, h, mm, ap) => `${(Number(h) % 12) + (ap === "P" ? 12 : 0)}:${mm}`)
		.replace(/,? at |, /g, " ")
		.trim();
const when = (ev: Item) => (ev.end && ev.end !== ev.start ? `${ko(ev.start)} ~ ${ko(ev.end)}` : ko(ev.start));

const load = (): State => {
	const s = existsSync(STATE) ? JSON.parse(readFileSync(STATE, "utf8")) : { seeded: false, mail: [], events: {}, soon: [], briefDate: "" };
	s.threads ??= {};
	if (Array.isArray(s.events)) s.events = Object.fromEntries(s.events.map((id: string) => [id, { summary: "", start: "", end: "" }]));
	return s;
};
const seen = (ev: Item, calOnly: readonly string[]): Seen => {
	const account = ev.account ? String(ev.account) : calOnly.length === 1 ? calOnly[0] : undefined;
	return { summary: String(ev.summary ?? ""), start: String(ev.start ?? ""), end: String(ev.end ?? ""), ...(ev.calendar ? { calendar: String(ev.calendar) } : {}), ...(account ? { account } : {}) };
};
const whenSeen = (e: Seen) => when(e as unknown as Item);
const norm = (s: string) => s.replace(/\s+/g, "").replace(/(예약|상담|미팅|회의)$/u, "").toLowerCase();
// An edit made from another app can come back under a new id; pair a new id with an event that vanished in the same
// poll when the titles match after trimming spaces and a trailing "예약/상담/미팅/회의", or one title contains the other.
const sameEvent = (a: Seen, b: Seen) => {
	const x = norm(a.summary);
	const y = norm(b.summary);
	return !!x && !!y && (x === y || x.includes(y) || y.includes(x));
};
const CAL_GET_MS = 30_000; // one event read over the network: seconds
const MAIL_READ_MS = 60_000; // one thread read over the network: seconds, a minute at most
const WHOAMI_MS = 30_000; // a local token check: seconds
const LIST_MS = 90_000; // a poll listing over the network: seconds, a minute and a half at most
const MISSING_KEEP_MS = 15 * 86_400_000;
const EVENT_NOT_FOUND = /event ".*" not found/i;
async function lookUp(id: string, e: Seen, calOnly: readonly string[]): Promise<"there" | "gone" | "unknown"> {
	const account = e.account ?? (calOnly.length === 1 ? calOnly[0] : undefined);
	const flags = [...(account ? ["--account", account] : accountFlags(calOnly)), ...(e.calendar ? ["--calendar", e.calendar] : [])];
	const r = await runLimited(["zele", "cal", "get", id, ...flags], CAL_GET_MS);
	if (r.code === 0) return /status:\s*cancelled/i.test(r.stdout) ? "gone" : "there";
	if (EVENT_NOT_FOUND.test(`${r.stderr}\n${r.stdout}`)) return "gone";
	log(`zele: event ${id} not checked: ${r.timedOut ? "timed out" : (r.stderr || r.stdout).trim().slice(0, 200)}`);
	return "unknown";
}
const addDays = (day: string, n: number) => {
	const [y, m, d] = day.split("-").map(Number);
	return new Date(y, m - 1, d + n).toLocaleDateString("sv-SE");
};
const save = (s: State) => writeAtomic(STATE, `${JSON.stringify(s)}\n`);
const cap = (xs: string[]) => xs.slice(-2000);

export async function zele(args: string[]): Promise<Item[]> {
	const r = await runLimited(["zele", ...args], LIST_MS);
	if (r.code !== 0) throw new Error(`zele ${args.join(" ")}: ${r.timedOut ? "timed out" : (r.stderr || r.stdout).trim().slice(0, 200)}`);
	return ((Bun.YAML.parse(r.stdout) as { items?: Item[] } | null)?.items ?? []) as Item[];
}

// An IMAP/SMTP-only account has no calendar and zele refuses every `cal` command for it; that is an empty calendar, not a failed tick,
// so the mail part still seeds, saves and posts. `none` is told, so the morning brief leaves the calendar out instead of reporting it unread.
const NO_CALENDAR = /Calendar is not available for IMAP\/SMTP accounts/i;
const calendar = (list: (args: string[]) => Promise<Item[]>, args: string[], none: () => void = () => {}): Promise<Item[]> =>
	list(args).catch(error => {
		if (!NO_CALENDAR.test(String((error as Error)?.message ?? error))) throw error;
		none();
		return [] as Item[];
	});

export type BriefMail = { key: string; source: string; from: string; subject: string; at: string; reply?: "needs" | "draft"; summary?: string };
export type BriefContext = {
	recentMailCount: number;
	bySource: Record<string, { recent: number; unreplied: number }>;
	unreplied: BriefMail[];
	ledger: { overdue: LedgerItem[]; dueToday: LedgerItem[]; soon: LedgerItem[]; otherOpenCount: number };
};
type BriefMailInput = Pick<MailRecord, "key" | "source" | "subject" | "from" | "at" | "dir" | "reply" | "summary" | "preview" | "needsReply" | "noReply" | "suggest">;

export function briefContext(today: string, opts: { now?: number; mails?: readonly BriefMailInput[]; ledgerItems?: readonly LedgerItem[] } = {}): BriefContext {
	const now = opts.now ?? Date.now();
	const cutoff = now - 24 * 3_600_000;
	const mails = opts.mails ?? mailRecords();
	const bySource: Record<string, { recent: number; unreplied: number }> = {};
	const unreplied: BriefMail[] = [];
	let recentMailCount = 0;
	for (const m of mails) {
		if (m.dir === "out") continue;
		const ts = Date.parse(m.at);
		if (!Number.isFinite(ts) || ts < cutoff) continue;
		recentMailCount++;
		const bucket = (bySource[m.source] ??= { recent: 0, unreplied: 0 });
		bucket.recent++;
		const st = replyOf(m);
		if (st === "needs" || st === "draft") {
			bucket.unreplied++;
			const summary = (shownSummary(m.summary) ?? m.preview ?? "").split(/\r?\n/).map(l => l.trim()).filter(Boolean).slice(0, 2).join(" / ").slice(0, 140);
			unreplied.push({ key: m.key, source: m.source, from: m.from, subject: m.subject, at: m.at, reply: st, ...(summary ? { summary } : {}) });
		}
	}
	unreplied.sort((a, b) => b.at.localeCompare(a.at));
	const open = (opts.ledgerItems ?? ledger.list()).filter(x => x.state === "open");
	const soonEnd = addDays(today, 3);
	const overdue = open.filter(x => !!x.due && x.due < today);
	const dueToday = open.filter(x => x.due === today);
	const soon = open.filter(x => !!x.due && x.due > today && x.due <= soonEnd);
	const otherOpenCount = Math.max(0, open.length - overdue.length - dueToday.length - soon.length);
	return { recentMailCount, bySource, unreplied, ledger: { overdue, dueToday, soon, otherOpenCount } };
}

// The morning brief's turn. Its shape is what the web draws as a briefing card (web/js/11-resultcard.js hcBriefParse): two or more
// `- HH:MM title` rows under a short heading, set apart by blank lines, and a mail count line ("메일 N통"). Without a calendar there is
// nothing to say about the day's events, so the calendar is not mentioned at all.
export function briefPrompt(today: string, only_: string, cal_: string, hasCalendar: boolean, ctx: BriefContext = briefContext(today)): string {
	const cal = hasCalendar
		? `today's calendar (zele cal events --today --all${cal_}): a short heading line "오늘 일정 N개", then one "- HH:MM title" line per event, a blank line before and after them; `
		: "";
	const skip = hasCalendar ? "" : " This account has no calendar: do not mention the calendar or events.";
	const sources = Object.entries(ctx.bySource).map(([src, c]) => `${src} ${c.recent}통(미답장 ${c.unreplied})`).join(", ");
	const mailLines = ctx.unreplied.slice(0, 8).map(m => `- [${m.source}] ${m.from} · ${m.subject}${m.reply === "draft" ? " (초안 대기)" : ""}${m.summary ? ` — ${m.summary}` : ""}`);
	const ledgerRows = [
		...ctx.ledger.overdue.map(x => `- [기한 지남 ${x.due}] ${x.what}${x.next ? ` (${x.next})` : ""}`),
		...ctx.ledger.dueToday.map(x => `- [오늘 마감] ${x.what}${x.next ? ` (${x.next})` : ""}`),
		...ctx.ledger.soon.map(x => `- [${x.due} 마감] ${x.what}${x.next ? ` (${x.next})` : ""}`),
	].slice(0, 8);
	const hasContextItems = ctx.recentMailCount > 0 || ctx.unreplied.length > 0 || ledgerRows.length > 0 || ctx.ledger.otherOpenCount > 0;
	const sections = [
		`[Unified mail context — last 24h across all sources]`,
		`Totals: 새 메일 ${ctx.recentMailCount}통, 답장할 메일 ${ctx.unreplied.length}통${sources ? ` (${sources})` : ""}`,
		...(mailLines.length ? mailLines : ["(no unreplied mail recorded in last 24h)"]),
		`[Unified ledger context — open/due items]`,
		...(ledgerRows.length ? ledgerRows : [ctx.ledger.otherOpenCount ? `(기한 없는 미완료 장부 ${ctx.ledger.otherOpenCount}건)` : "(no due ledger items)"]),
		...(ledgerRows.length && ctx.ledger.otherOpenCount ? [`(외 기한 없는 미완료 ${ctx.ledger.otherOpenCount}건)`] : []),
	].join("\n");
	const skipRule = hasContextItems
		? "There are real mail or ledger items in the unified context above: do not skip and do not say there is nothing to report."
		: "Skip if there is nothing (no calendar events, no mail, and no due ledger items).";
	return `morning brief for ${today}, in this shape: one opening sentence naming it 아침 브리핑; ${cal}use the unified mail context below (all mail sources including zele and external/custom mail plugins; you may run \`zele mail list --filter "is:unread newer_than:1d"${only_}\` only to catch any unstored personal mail without double-counting) and keep the count line exact ("새 메일 N통, 답장할 메일 M통이에요.") with at most 5 short "- " lines for the mail that needs the owner across all sources; also include a short "장부 마감/할 일" section when open/due ledger items exist. Short, no bold headings.${skip} ${skipRule}\n\n${sections}`;
}

const ACCOUNTS_TTL_MS = 60_000;
const accountsCache = new Map<string, { at: number; list: string[] }>();
const accountsInFlight = new Map<string, Promise<string[]>>();

export async function zeleAccounts(run: (argv: string[], ms: number) => Promise<{ code: number; stdout: string; stderr: string; timedOut: boolean }> = runLimited): Promise<string[]> {
	if (!Bun.which("zele")) return [];
	const useCache = run === runLimited;
	const key = `${process.env.PATH ?? ""}\0${process.env.HOME ?? ""}`;
	const now = Date.now();
	if (useCache) {
		const hit = accountsCache.get(key);
		if (hit && now - hit.at < ACCOUNTS_TTL_MS) return hit.list;
		const busy = accountsInFlight.get(key);
		if (busy) return busy;
	}
	const fetchAccounts = (async () => {
		const r = await run(["zele", "whoami"], WHOAMI_MS);
		const text = r.stdout;
		if (r.timedOut || r.code !== 0 || /not authenticated/i.test(text)) return [];
		const list = [...new Set(text.match(/[\w.+-]+@[\w-]+\.[\w.-]+/g) ?? [])];
		if (useCache && list.length) accountsCache.set(key, { at: Date.now(), list });
		return list;
	})();
	if (!useCache) return fetchAccounts;
	const tracked = fetchAccounts.finally(() => accountsInFlight.delete(key));
	accountsInFlight.set(key, tracked);
	return tracked;
}

// `zele mail read <thread>` prints a header, then one block per message split by a line of `─`: `From: Name <addr> [unread]`, `To:`, `Date:`,
// optional `Auth:`, a blank line, the body. A block without a `From:` line (the header) is not a message.
export type ThreadMessage = { from: string; to: string; date: string; body: string };
const SEPARATOR = /^\s*─{3,}\s*$/;
export function parseThread(text: string): ThreadMessage[] {
	const blocks: string[][] = [[]];
	for (const line of text.replace(/\r\n?/g, "\n").split("\n")) {
		if (SEPARATOR.test(line)) blocks.push([]);
		else blocks.at(-1)!.push(line);
	}
	const out: ThreadMessage[] = [];
	for (const lines of blocks) {
		const at = lines.findIndex(l => /^From:\s/.test(l));
		if (at < 0) continue;
		const blank = lines.findIndex((l, i) => i > at && !l.trim());
		const head = lines.slice(at, blank < 0 ? lines.length : blank);
		out.push({
			from: lines[at].replace(/^From:\s*/, "").replace(/\s*\[unread\]\s*$/i, "").trim(),
			to: head.find(l => /^\s*To:\s/.test(l))?.replace(/^\s*To:\s*/, "").trim() ?? "",
			date: head.find(l => /^\s*Date:\s/.test(l))?.replace(/^\s*Date:\s*/, "").trim() ?? "",
			body: blank < 0 ? "" : lines.slice(blank + 1).join("\n").trim(),
		});
	}
	return out;
}

const AGO_MS = { m: 60_000, h: 3_600_000, d: 86_400_000 } as const;
const AGO = /^(?:(just now)|(\d{1,3})([mhd]) ago)$/i;
const YEAR = /(?<!\d)(?:19|20)\d\d(?!\d)/;
const YMD = /(\d{4})\D+(\d{1,2})\D+(\d{1,2})/;

/**
 * The earliest time a thread message's `Date:` text can mean, relative to `now` (ms). `zele mail read` prints dates through its own formatter:
 * "just now", "<N>m ago", "<N>h ago", "<N>d ago", then a short date without the year, or with it past 365 days. A relative text is one unit wide
 * ("5m ago" is 5 to 6 minutes old), so it returns the far end ("5m ago" = now - 6m). A date with a year, RFC or ISO, parses as itself; a date without a year
 * or text it does not know is NaN, never a guess.
 */
export function threadDate(text: string, now: number): number {
	const t = text.trim();
	const ago = AGO.exec(t);
	if (ago) return ago[1] ? now - 60_000 : now - (Number(ago[2]) + 1) * AGO_MS[ago[3].toLowerCase() as keyof typeof AGO_MS];
	if (!YEAR.test(t)) return Number.NaN;
	const parsed = Date.parse(t);
	if (!Number.isNaN(parsed)) return parsed;
	const ymd = YMD.exec(t);
	return ymd ? new Date(Number(ymd[1]), Number(ymd[2]) - 1, Number(ymd[3])).getTime() : Number.NaN;
}

// Where a client starts quoting the earlier mail; everything from there on is not the new text.
const QUOTE_START = [/^On .+wrote:\s*$/i, /^20\d\d[.\-/년 ].*작성:?\s*$/, /^-{2,}\s*(Original Message|원본 메시지)\s*-{2,}$/i, /^(From|보낸 사람):\s/i];
/** The new text of a message: quoted lines, the quoted earlier mail and a `-- ` signature dropped (`keepSignature`: the signature stays, it says who wrote). */
export function newText(body: string, keepSignature = false): string {
	const kept: string[] = [];
	for (const line of body.split("\n")) {
		const t = line.trim();
		if (QUOTE_START.some(r => r.test(t)) || (!keepSignature && (line === "-- " || t === "--"))) break;
		if (!t.startsWith(">")) kept.push(line);
	}
	return kept.join("\n").trim();
}

const CONTEXT_MESSAGES = 6, CONTEXT_CLIP = 600, CONTEXT_MAX = 2000;
/** A `zele mail read` thread for a draft: `text` = the newest message not from the owner (signature kept, quoted history cut), `context` = the earlier
 *  messages, newest last. Text that is not a thread comes back as it is. */
export function threadText(read: string, own: ReadonlySet<string>): { text: string; context?: string } {
	const messages = parseThread(read);
	if (!messages.length) return { text: read };
	const last = messages.findLastIndex(m => !isOwnAddress(m.from, own));
	const at = last < 0 ? messages.length - 1 : last;
	const lines: string[] = [];
	let size = 0;
	for (const m of messages.slice(Math.max(0, at - CONTEXT_MESSAGES), at).reverse()) {
		const line = `${isOwnAddress(m.from, own) ? "(the user)" : m.from}: ${newText(m.body).slice(0, CONTEXT_CLIP)}`;
		if (size + line.length > CONTEXT_MAX) break;
		size += line.length + 1;
		lines.unshift(line);
	}
	return { text: newText(messages[at]!.body, true), ...(lines.length ? { context: lines.join("\n") } : {}) };
}

const REQUEST = /부탁|요청|문의|가능|할 수 있|please|could|can you/i;
// An ack has to say thanks or "received": a short note without it ("see the file", "3pm then") may still need the owner.
const THANKS = /감사|고맙|잘 받았|받았습니다|확인했습니다|thank|received|got it/i;
/** A short thank-you or "received" note: a thanks word, no question, no request words, at most 4 lines / 300 chars. An empty note is not one,
 * since it may carry only an attachment the owner has to look at. */
export function isAck(body: string): boolean {
	const text = newText(body);
	return THANKS.test(text) && !/[?？]/.test(text) && !REQUEST.test(text) && text.split("\n").filter(l => l.trim()).length <= 4 && text.length <= 300;
}

/** The thread is answered and everything the other side wrote after the owner's last message is only an acknowledgement. */
export function onlyAcksAfterOwner(messages: ThreadMessage[], own: ReadonlySet<string>): boolean {
	const reply = messages.findLastIndex(m => isOwnAddress(m.from, own));
	return reply >= 0 && reply < messages.length - 1 && messages.slice(reply + 1).every(m => isAck(m.body));
}

export const zeleRead = async (id: string, account: string): Promise<string> => {
	const r = await runLimited(["zele", "mail", "read", id, ...(account ? ["--account", account] : watchFlags())], MAIL_READ_MS);
	if (r.code !== 0) throw new Error(r.timedOut ? "timed out" : r.stderr.trim().slice(0, 200));
	return r.stdout;
};

/** The first message of a thread as `zele mail read --raw` prints it: its From and Reply-To addresses (each undefined when absent). */
export type RawReplyTo = { from?: string; replyTo?: string };

function firstAddress(value: string | undefined): string | undefined {
	let text = value?.replace(/"(?:[^"\\]|\\.)*"/g, "");
	for (let prev = ""; text !== undefined && prev !== text; ) {
		prev = text;
		text = text.replace(/\((?:[^()\\]|\\.)*\)/g, "");
	}
	return text?.match(/<([^<>\s]+@[^<>\s]+)>|([^\s<>,;:]+@[^\s<>,;:]+)/)?.slice(1).find(Boolean);
}

/** The first address of the From and of the Reply-To header in a raw RFC 822 message (`Name <a@b>` or bare); only the header block is read, so a body line "Reply-To:" never counts. */
export function parseReplyTo(raw: string): RawReplyTo {
	const header: string[] = [];
	for (const line of raw.split(/\r?\n/)) {
		if (line === "") break;
		if (/^[ \t]/.test(line) && header.length) header[header.length - 1] += ` ${line.trim()}`;
		else header.push(line);
	}
	const valueOf = (name: RegExp) => header.find(l => name.test(l))?.replace(/^[^:]*:/, "");
	const from = firstAddress(valueOf(/^from[ \t]*:/i)), replyTo = firstAddress(valueOf(/^reply-to[ \t]*:/i));
	return { ...(from ? { from } : {}), ...(replyTo ? { replyTo } : {}) };
}

/** The From and Reply-To of a thread's first message, from its raw text (`zele mail read <id> --raw`, a read: nothing is sent). A failed or timed-out read gives none and one log line: the reply then goes to the sender. */
export async function zeleReplyTo(id: string, account: string): Promise<RawReplyTo | undefined> {
	const r = await runLimited(["zele", "mail", "read", id, "--raw", ...(account ? ["--account", account] : watchFlags())], MAIL_READ_MS);
	if (r.code !== 0) {
		log(`zele: raw message of ${id} not read: ${r.timedOut ? "timed out" : r.stderr.trim().slice(0, 200)}`);
		return undefined;
	}
	return parseReplyTo(r.stdout);
}

// zele lists a thread with the count and the date of its newest message; together they name that message (a new answer raises the count).
// A recent message's date is its age ("just now", "5m ago", "6h ago", "2d ago"), which changes while the message stays the same, so an
// age is left out of the stamp and the count alone names the message; a stamp noted with an age compares the same way. Once the message
// is old enough zele shows its date instead of its age, so a stamp without a date matches any date at the same count.
const AGE = /^(?:just now|\d+\s*[smhdw] ago|방금(?:\s*전)?|\d+\s*(?:초|분|시간|일|주)\s*전)$/i;
const stamp = (messages: unknown, date: unknown): string => `${messages ?? ""}|${AGE.test(String(date ?? "").trim()) ? "" : (date ?? "")}`;
const stampOf = (m: Item): string => stamp(m.messages, m.date);
const sameStamp = (noted: string, m: Item): boolean => {
	const bar = noted.indexOf("|");
	const [a, b] = [bar < 0 ? noted : stamp(noted.slice(0, bar), noted.slice(bar + 1)), stampOf(m)];
	if (a === b) return true;
	const [na, da] = [a.slice(0, a.indexOf("|")), a.slice(a.indexOf("|") + 1)];
	const [nb, db] = [b.slice(0, b.indexOf("|")), b.slice(b.indexOf("|") + 1)];
	return na === nb && (!da || !db);
};
const THREADS_MAX = 2000;
const newMail = (m: Item): NewMail => ({ id: String(m.id), message: stampOf(m), account: String(m.account ?? ""), from: String(m.from ?? ""), to: String(m.to ?? ""), ...(m.cc ? { cc: String(m.cc) } : {}), subject: String(m.subject ?? ""), snippet: String(m.snippet ?? "").slice(0, 400) });

// `zele mail list` lists threads and `from` is the sender of the newest message of the thread, so the state of a thread follows its LAST
// message: the owner's own (a sign the thread was answered) or someone else's (a new mail, again, if it is newer than what the watch saw).
// The list is not limited to unread: an answer in a thread the owner already read must still be seen, so each thread's newest message
// (stampOf) is compared with the one noted in `threads`; a thread never seen before still needs to be unread to count as new mail.
// The sent folder is read too, so a reply he wrote after reading the thread (no longer unread) still closes it.
// A thank-you the other side sends after the owner's reply is read from the thread and not posted: it needs no draft and no conversation.
// A thread that cannot be read is posted, so a failure only makes the watch louder.
// `only`: the accounts every list call is limited to (`--account`, repeatable); none = all of them. With one account the CLI may leave `account` out of its list, so it is filled in.
// `calOnly`: the same for the calendar calls (`zele.calendar_accounts`, else `only`).
export async function tick(h: Hooks, now = new Date(), list: (args: string[]) => Promise<Item[]> = zele, read: (id: string, account: string) => Promise<string> = zeleRead, only: readonly string[] = watchList(), calOnly: readonly string[] = calendarList().length ? calendarList() : only): Promise<void> {
	const s = load();
	// A state recorded for another set of accounts (the list changed) makes this run a first run: what it lists is recorded with no notices, so a newly
	// watched account's recent mail is not posted all at once, the events of a newly read calendar are not each reported as new, and the events of an
	// account no longer watched are forgotten, not reported as cancelled.
	const key = (xs: readonly string[]) => xs.map(a => a.toLowerCase()).sort().join(",");
	const watch = key(only) + (key(calOnly) === key(only) ? "" : ` cal:${key(calOnly)}`);
	if ((s.watch ?? "") !== watch) Object.assign(s, { seeded: false, events: {}, soon: [], watch });
	const flags = accountFlags(only);
	const calFlags = accountFlags(calOnly);
	const named = (m: Item): Item => (only.length === 1 && !m.account ? { ...m, account: only[0] } : m);
	const [mailRows, sentRows] = await Promise.all([
		list(["mail", "list", "--filter", "newer_than:2d", "--limit", "60", ...flags]),
		list(["mail", "list", "--folder", "sent", "--filter", "newer_than:2d", "--limit", "40", ...flags]).catch(error => (log(`zele: sent folder not read: ${(error as Error).message}`), [] as Item[])),
	]);
	const mail = mailRows.map(named), sent = sentRows.map(named);
	const own = ownAddresses([...mail, ...sent].flatMap(m => (m.account ? [String(m.account)] : [])));
	const note = (m: Item, isOwn: boolean) => void ((s.threads[String(m.id)] = { n: stampOf(m), own: isOwn, at: now.getTime() }));
	for (const m of [...mail, ...sent]) {
		if (!isOwnAddress(String(m.from ?? ""), own)) continue;
		const before = s.threads[String(m.id)];
		if (before?.own && sameStamp(before.n, m)) continue;
		// His older message, still listed (the sent folder) after the other side wrote a newer one, is not an answer to it.
		if (before && Number.parseInt(before.n, 10) > Number(m.messages)) continue;
		note(m, true);
		await h.sent?.(newMail(m));
	}
	const toRead: Item[] = [];
	for (const m of mail) {
		const key = String(m.id);
		if (s.seeded && s.threads[key]?.own && !isOwnAddress(String(m.from ?? ""), own) && !isNoise(m) && !toRead.some(r => String(r.id) === key)) toRead.push(m);
	}
	const threadReads = new Map(await mapLimit(toRead, 3, async m => {
		const key = String(m.id);
		return [key, await read(key, String(m.account ?? "")).then(parseThread, error => (log(`zele: thread ${key} not read: ${(error as Error).message}`), [] as ThreadMessage[]))] as const;
	}));
	for (const m of mail) {
		const key = String(m.id);
		if (isOwnAddress(String(m.from ?? ""), own)) continue;
		const before = s.threads[key];
		const older = !before && s.mail.includes(key);
		if (before && !before.own && sameStamp(before.n, m)) continue;
		note(m, false);
		// Never seen before: only an unread thread is new mail (a read one is old news). Seen before: its newest message is new, read or not.
		if (older || (!before && m.flags !== undefined && !/unread/i.test(String(m.flags)))) continue;
		if (!s.seeded) continue;
		if (isNoise(m)) {
			log(`zele: skipped noise mail ${m.from} | ${m.subject}`);
			continue;
		}
		if (before?.own) {
			const messages = threadReads.get(key) ?? [];
			if (onlyAcksAfterOwner(messages, own)) {
				log(`zele: skipped thread ${key}: only an acknowledgement after the owner's reply`);
				continue;
			}
		}
		await h.mail(newMail(m));
	}
	// The mailbox's own state of every listed thread, on every poll: what dotz shows follows it (hub/mail.ts syncMailStates).
	const states = new Map<string, { id: string; read?: boolean; unread?: boolean; replied?: boolean; starred?: boolean; trashed?: boolean; archived?: boolean }>();
	for (const m of [...mail, ...sent]) {
		const id = String(m.id ?? "");
		if (!id || states.has(id)) continue;
		const read = m.flags === undefined ? undefined : !/unread/i.test(String(m.flags));
		// Starred, trashed and in-inbox come from the same list output (flags / labels), no extra call; archived is only ever reported as false (INBOX label present).
		const marks = `${m.flags ?? ""} ${m.labels ?? ""}`;
		states.set(id, { id, ...(read !== undefined ? { read } : {}), ...(isOwnAddress(String(m.from ?? ""), own) ? { replied: true } : {}), ...(m.flags !== undefined ? { starred: /star/i.test(marks) } : {}), ...(/\btrash\b/i.test(marks) ? { trashed: true } : {}), ...(/\binbox\b/i.test(String(m.labels ?? "")) ? { archived: false } : {}) });
	}
	if (states.size) await h.states?.([...states.values()]);

	let hasCalendar = true;
	const noCalendar = () => void (hasCalendar = false);
	const today = now.toLocaleDateString("sv-SE");
	const lastDay = s.seeded ? s.lastCalendarDay : undefined;
	const windowEndNext = lastDay && lastDay < today ? addDays(lastDay, 14) : undefined;
	const enteredFrom = windowEndNext && windowEndNext < today ? today : windowEndNext;
	const [upcomingRows, soon, enteredRows] = await Promise.all([
		calendar(list, ["cal", "events", "--days", "14", "--all", "--limit", "100", ...calFlags], noCalendar),
		calendar(list, ["cal", "events", "--from", now.toISOString(), "--to", "+45m", "--all", ...calFlags], noCalendar),
		enteredFrom ? calendar(list, ["cal", "events", "--from", enteredFrom, "--to", addDays(today, 13), "--all", "--limit", "100", ...calFlags]) : Promise.resolve([] as Item[]),
	]);
	s.lastCalendarDay = today;
	const entered = new Set(enteredRows.map(ev => String(ev.id)));
	const upcoming = upcomingRows.filter(ev => !isHoliday(ev));
	const current = new Map<string, Seen>();
	for (const ev of upcoming) if (!current.has(String(ev.id))) current.set(String(ev.id), seen(ev, calOnly));
	for (const [id, e] of Object.entries(s.events)) {
		if (current.has(id)) continue;
		if (!e.summary || (e.missingSince !== undefined && now.getTime() - e.missingSince > MISSING_KEEP_MS)) delete s.events[id];
	}
	const vanished = Object.entries(s.events).filter(([id, e]) => !current.has(id) && e.missingSince === undefined);
	const fresh: [string, Seen][] = [];
	for (const [id, e] of current) {
		const prev = s.events[id];
		if (!prev) fresh.push([id, e]);
		else if (s.seeded && prev.summary && (prev.summary !== e.summary || ko(prev.start) !== ko(e.start) || ko(prev.end) !== ko(e.end))) (h.calendar ?? h.alert)(`일정 변경: ${whenSeen(prev)} · ${prev.summary} -> ${whenSeen(e)} · ${e.summary}`);
		s.events[id] = e;
	}
	for (const [id, e] of fresh) {
		const i = vanished.findIndex(([, v]) => sameEvent(v, e));
		if (i >= 0) {
			const [oldId, old] = vanished.splice(i, 1)[0];
			delete s.events[oldId];
			if (s.seeded) (h.calendar ?? h.alert)(`일정 변경: ${whenSeen(old)} · ${old.summary} -> ${whenSeen(e)} · ${e.summary}`);
		} else if (s.seeded && !entered.has(id)) (h.calendar ?? h.alert)(`새 일정: ${whenSeen(e)} · ${e.summary}`);
	}
	const resolved = vanished.length ? await mapLimit(vanished, 3, async ([id, e]) => [id, e, s.seeded ? await lookUp(id, e, calOnly) : ("gone" as const)] as const) : [];
	for (const [id, e, found] of resolved) {
		if (found === "gone") {
			if (s.seeded) (h.calendar ?? h.alert)(`일정 취소: ${whenSeen(e)} · ${e.summary}`);
			delete s.events[id];
		} else s.events[id] = { ...e, missingSince: now.getTime() };
	}

	for (const ev of soon) {
		const key = `${ev.id}:${ev.start}`;
		if (s.soon.includes(key)) continue;
		s.soon.push(key);
		if (s.seeded && !isAllDay(ev) && !isHoliday(ev)) (h.calendar ?? h.alert)(`곧 시작: ${when(ev)} · ${ev.summary}`);
	}

	if (s.seeded && now.getHours() >= BRIEF_HOUR && s.briefDate !== today) {
		s.briefDate = today;
		const only_ = flags.length ? ` ${flags.join(" ")}` : "";
		const cal_ = calFlags.length ? ` ${calFlags.join(" ")}` : "";
		h.brief(briefPrompt(today, only_, cal_, hasCalendar, briefContext(today, { now: now.getTime() })));
	}
	if (!s.seeded) log(`zele: first run recorded ${mail.length} mails, ${upcoming.length} events (no notices)`);
	s.seeded = true;
	s.mail = cap(s.mail);
	const noted = Object.entries(s.threads);
	if (noted.length > THREADS_MAX) s.threads = Object.fromEntries(noted.sort((a, b) => b[1].at - a[1].at).slice(0, THREADS_MAX));
	s.soon = cap(s.soon);
	save(s);
}

const ZELE_BACKOFF_CAP_MS = 15 * 60_000;
export function nextZelePollMs(fails: number, baseMs = POLL_MS, rand = Math.random, rateLimited = false): number {
	const exp = fails > 0 ? Math.min(Math.max(baseMs, ZELE_BACKOFF_CAP_MS), baseMs * 2 ** (rateLimited ? Math.max(1, fails) : fails)) : baseMs;
	return Math.round(exp * (0.85 + rand() * 0.3));
}

const said = new Set<string>(); // listed addresses already reported as not logged in: once, not at every retry
export async function startZele(h: Hooks, opts?: { pollMs?: number; rand?: () => number; runTick?: (h: Hooks) => Promise<void>; signal?: AbortSignal }): Promise<void> {
	if (zcfg.enabled === false) return;
	const accounts = await zeleAccounts();
	const { watch, missing, none } = resolveWatch(accounts, wanted());
	if (accounts.length) for (const a of missing) if (!said.has(a.toLowerCase())) (said.add(a.toLowerCase()), log(`zele: ${a} in zele.accounts is not logged in (zele login), ignored`));
	if (!accounts.length || none) {
		log("zele: no accounts (zele login), mail and calendar watching off; checking again in 10 min");
		if (!opts?.signal?.aborted) setTimeout(() => void startZele(h, opts), NO_ACCOUNT_RETRY_MS);
		return;
	}
	// Every logged-in account stays the owner's own address, watched or not: his mail from an account dotz does not watch is still his.
	setOwnAddresses("zele", accounts);
	h.accounts?.(accounts);
	watching = watch;
	const cal = resolveWatch(accounts, wantedCalendar());
	for (const a of cal.missing) if (!said.has(a.toLowerCase())) (said.add(a.toLowerCase()), log(`zele: ${a} in zele.calendar_accounts is not logged in (zele login), ignored`));
	calendarWatching = cal.watch;
	const basePollMs = opts?.pollMs ?? POLL_MS;
	const rand = opts?.rand ?? (process.env.NODE_ENV === "test" ? () => 0.5 : Math.random);
	const runTick = opts?.runTick ?? tick;
	log(`zele: watching ${(watch.length ? watch : accounts).join(", ")} every ${basePollMs / 1000}s${cal.watch.length ? `, calendar from ${cal.watch.join(", ")}` : ""}`);
	let fails = 0;
	const loop = async () => {
		if (opts?.signal?.aborted) return;
		let rateLimited = false;
		try {
			await runTick(h);
			fails = 0;
		} catch (error) {
			fails++;
			const msg = (error as Error).message;
			rateLimited = /\b429\b|rate.?limit|quota|too many requests/i.test(msg);
			log(`zele: ${msg}`);
			if (fails === 3) h.alert(`메일·일정 확인이 3번 연속 실패했어요: ${msg.slice(0, 200)}. zele whoami / zele login으로 계정을 확인해 주세요.`);
		}
		if (!opts?.signal?.aborted) setTimeout(loop, nextZelePollMs(fails, basePollMs, rand, rateLimited));
	};
	void loop();
}
