// The owner's work ledger: what he must handle, kept in one file (<data>/ledger.json, mode 600). No model call here; the day-before and morning
// notices that read it are hub/ledger-tick.ts, the tool and routes that fill it come from the agent (extension dotz_ledger, /api/ledger).
// The store is a factory over { file, now } so a test brings its own file and clock; every call reads the file and writes it back whole (a few
// dozen items at most), so a second process or a hand edit is never overwritten from a stale copy.
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { DATA_DIR, readJsonOrQuarantine, writeAtomic } from "./config.ts";

export type LedgerSource = { kind: "conversation" | "mail"; /** The conversation target or the mail id. */ ref?: string; /** The project (ch:/th: target) the item belongs to. */ project?: string };
export type LedgerItem = {
	id: string;
	what: string;
	source: LedgerSource;
	/** Local date, YYYY-MM-DD. */
	due?: string;
	/** What to do next. */
	next?: string;
	state: "open" | "done" | "cancelled";
	created: string;
	closed?: string;
	told?: { before?: string; morning?: string };
};
export type LedgerInput = { what: string; source: LedgerSource; due?: string; next?: string };
export type LedgerEdit = { what?: string; source?: LedgerSource; due?: string | null; next?: string | null };
export type Ledger = {
	add(input: LedgerInput): LedgerItem;
	/** Open items first, by due date (none last), then by creation; closed items after them, newest closed first. */
	list(): LedgerItem[];
	done(id: string): LedgerItem;
	cancel(id: string): LedgerItem;
	/** `due` / `next` null clears the field; a changed due date clears the told marks. */
	edit(id: string, patch: LedgerEdit): LedgerItem;
	/** Records now as the time the items were told before / in the morning. */
	mark(ids: string[], kinds: ("before" | "morning")[]): void;
};

export function createLedger(deps: { file: string; now: () => number }): Ledger {
	const read = (): LedgerItem[] => readJsonOrQuarantine<LedgerItem[]>(deps.file, () => [], { keepGood: false });
	const write = (items: LedgerItem[]): void => writeAtomic(deps.file, `${JSON.stringify(items, null, 2)}\n`, 0o600);
	const stamp = (): string => new Date(deps.now()).toISOString();
	const change = (id: string, apply: (item: LedgerItem) => void): LedgerItem => {
		const items = read(), item = items.find(x => x.id === id);
		if (!item) throw new Error(`no ledger item ${id}`);
		apply(item);
		write(items);
		return item;
	};
	const close = (id: string, state: "done" | "cancelled"): LedgerItem => change(id, item => Object.assign(item, { state, closed: stamp() }));
	return {
		add(input) {
			const items = read();
			let id = randomBytes(3).toString("hex");
			while (items.some(x => x.id === id)) id = randomBytes(3).toString("hex");
			const item: LedgerItem = { id, what: input.what, source: input.source, ...(input.due ? { due: input.due } : {}), ...(input.next ? { next: input.next } : {}), state: "open", created: stamp() };
			write([...items, item]);
			return item;
		},
		list() {
			const open = read().filter(x => x.state === "open").sort((a, b) => (a.due ?? "9999").localeCompare(b.due ?? "9999") || a.created.localeCompare(b.created));
			const closed = read().filter(x => x.state !== "open").sort((a, b) => (b.closed ?? "").localeCompare(a.closed ?? ""));
			return [...open, ...closed];
		},
		mark(ids, kinds) {
			const items = read(), at = stamp();
			for (const item of items) if (ids.includes(item.id)) item.told = { ...item.told, ...Object.fromEntries(kinds.map(k => [k, at])) };
			write(items);
		},
		done: id => close(id, "done"),
		cancel: id => close(id, "cancelled"),
		edit: (id, patch) =>
			change(id, item => {
				if (patch.what !== undefined) item.what = patch.what;
				if (patch.source !== undefined) item.source = patch.source;
				// A new due date is told again: the marks were for the old one.
				if (patch.due !== undefined && patch.due !== item.due) delete item.told;
				for (const key of ["due", "next"] as const) {
					if (patch[key] === null) delete item[key];
					else if (patch[key] !== undefined) item[key] = patch[key];
				}
			}),
	};
}

/** The gateway's ledger. */
export const ledger: Ledger = createLedger({ file: join(DATA_DIR, "ledger.json"), now: Date.now });

const pad = (n: number): string => String(n).padStart(2, "0");
const KST_DAY = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul", year: "numeric", month: "2-digit", day: "2-digit" });
/** The local date of `ms` (plus `plusDays`) as YYYY-MM-DD, the form a due date is kept in. */
export function localDate(ms: number, plusDays = 0): string {
	return KST_DAY.format(ms + plusDays * 86_400_000);
}

export type MailDeadlineInput = { subject: string; summary?: string; body?: string; todo?: readonly string[]; refDate?: Date };
export type MailDeadline = { due: string; what: string; next?: string };

const DEADLINE_CUE = /(?:까지|마감|기한|기일|납기|제출|회신|답변|송부|완료|검토|\bdue\b|\bdeadline\b|\bby\s+(?:\d|mon|tue|wed|thu|fri|sat|sun|today|tomorrow))/i;
const NO_ACTION_LINE = /따로\s*할\s*일은\s*없|할\s*일\s*없음|별도\s*(?:회신|조치|답변)\s*(?:불필요|필요\s*없)|회신\s*필요\s*없|참고만\s*하/;
const FULL_DATE = /(20\d{2})\s*[-./년]\s*(\d{1,2})\s*[-./월]\s*(\d{1,2})\s*일?/;
const MONTH_DAY_KO = /(?<!\d)(\d{1,2})\s*월\s*(\d{1,2})\s*일/;
const MONTH_DAY_SLASH = /(?<!\d)(\d{1,2})\/(\d{1,2})(?=\s*(?:\([월화수목금토일]\)|까지|마감|기한))/;
const REL_TODAY = /(?:오늘|금일)\s*(?:오전|오후|중|내)?\s*(?:까지|마감|기한|중)/;
const REL_TOMORROW = /(?:내일|익일)\s*(?:오전|오후|중|내)?\s*(?:까지|마감|기한)/;
const REL_TWO_DAYS = /모레\s*(?:오전|오후|중|내)?\s*(?:까지|마감|기한)/;
const REL_WEEKDAY = /(이번\s*주|다음\s*주)?\s*(월|화|수|목|금|토|일)(?:요일)?\s*(?:오전|오후|\d{1,2}시)?\s*(?:까지|마감)/;
const WEEKDAYS = ["일", "월", "화", "수", "목", "금", "토"] as const;

function validYmd(y: number, m: number, d: number, refMs: number): string | undefined {
	if (m < 1 || m > 12 || d < 1 || d > 31) return undefined;
	const dt = new Date(y, m - 1, d);
	if (dt.getFullYear() !== y || dt.getMonth() !== m - 1 || dt.getDate() !== d) return undefined;
	const diffDays = (dt.getTime() - refMs) / 86_400_000;
	if (diffDays < -31 || diffDays > 366) return undefined;
	return `${y}-${pad(m)}-${pad(d)}`;
}

function parseDeadlineDate(line: string, refDate: Date): string | undefined {
	const refMs = refDate.getTime();
	const full = FULL_DATE.exec(line);
	if (full) return validYmd(Number(full[1]), Number(full[2]), Number(full[3]), refMs);
	const md = MONTH_DAY_KO.exec(line) ?? MONTH_DAY_SLASH.exec(line);
	if (md) {
		const m = Number(md[1]), d = Number(md[2]), y = refDate.getFullYear();
		return validYmd(y, m, d, refMs) ?? validYmd(y + 1, m, d, refMs);
	}
	if (REL_TODAY.test(line)) return localDate(refMs, 0);
	if (REL_TOMORROW.test(line)) return localDate(refMs, 1);
	if (REL_TWO_DAYS.test(line)) return localDate(refMs, 2);
	const wd = REL_WEEKDAY.exec(line);
	if (wd) {
		const target = WEEKDAYS.indexOf(wd[2] as (typeof WEEKDAYS)[number]);
		if (target >= 0) {
			const cur = refDate.getDay();
			let delta = (target - cur + 7) % 7;
			if (wd[1]?.includes("다음")) delta += delta === 0 ? 7 : (7 - cur > target ? 0 : 7);
			if (wd[1]?.includes("다음") && delta < 7 - cur) delta += 7;
			return localDate(refMs, delta);
		}
	}
	return undefined;
}

const cleanSubject = (s: string): string =>
	s.replace(/^\s*(?:(?:re|fw|fwd|답장|회신|전달)\s*(?:\[\d+\])?\s*[:：]\s*)+/gi, "").replace(/\s+/g, " ").trim().slice(0, 80);
const normWhat = (s: string): string => s.replace(/\s+/g, "").toLowerCase();

export function extractMailDeadline(input: MailDeadlineInput): MailDeadline | undefined {
	const refDate = input.refDate ?? new Date();
	const summary = (input.summary ?? "").trim();
	const todos = (input.todo ?? []).map(t => t.trim()).filter(Boolean);
	if (summary && NO_ACTION_LINE.test(summary) && !todos.length) return undefined;
	const candidates: string[] = [
		...todos,
		...summary.split(/\r?\n/),
		...(input.body ? input.body.slice(0, 2000).split(/\r?\n/) : []),
		input.subject,
	].map(l => l.replace(/\*\*/g, "").trim()).filter(Boolean);
	for (const line of candidates) {
		if (NO_ACTION_LINE.test(line) || !DEADLINE_CUE.test(line)) continue;
		const due = parseDeadlineDate(line, refDate);
		if (!due) continue;
		const what = cleanSubject(input.subject) || line.slice(0, 80);
		const next = line !== what ? line.slice(0, 120) : undefined;
		return { due, what, ...(next ? { next } : {}) };
	}
	return undefined;
}

export function registerMailDeadline(
	store: Ledger,
	input: MailDeadlineInput & { key: string; project?: string },
): { added: true; item: LedgerItem } | { added: false; existing?: LedgerItem } {
	const found = extractMailDeadline(input);
	if (!found) return { added: false };
	const items = store.list();
	const byRef = items.find(x => x.source.kind === "mail" && x.source.ref === input.key);
	if (byRef) return { added: false, existing: byRef };
	const want = normWhat(found.what);
	const bySame = items.find(x => x.state === "open" && x.due === found.due && normWhat(x.what) === want);
	if (bySame) return { added: false, existing: bySame };
	const item = store.add({
		what: found.what,
		source: { kind: "mail", ref: input.key, ...(input.project ? { project: input.project } : {}) },
		due: found.due,
		...(found.next ? { next: found.next } : {}),
	});
	return { added: true, item };
}

export type LedgerNoticeItem =
	| { kind: "due" | "overdue" | "tomorrow"; id: string; title: string; next?: string; due?: string; project?: string; state?: "done" | "cancelled" }
	| { kind: "stalled"; key: string; project?: string; line: string; days: number; state?: "cleared" }
	| { kind: "waiting"; count: number };

export type LedgerNoticePayload = { date: string; items: LedgerNoticeItem[] };

export type LedgerNoticeMatch =
	| { kind: "ledger"; id: string; state: "done" | "cancelled" }
	| { kind: "stalled"; key: string; line?: string };

export function isLedgerNoticePayload(v: unknown): v is LedgerNoticePayload {
	return Boolean(v && typeof v === "object" && typeof (v as LedgerNoticePayload).date === "string" && Array.isArray((v as LedgerNoticePayload).items));
}

export function ledgerOutboxFields(e: { ts: string; ledger_key?: unknown; ledger?: unknown }, key?: string): { key?: string; ledger?: LedgerNoticePayload } {
	const ledgerKey = typeof e.ledger_key === "string" && e.ledger_key ? e.ledger_key : key ?? `ledger:${e.ts.slice(0, 10)}`;
	return { key: ledgerKey, ...(isLedgerNoticePayload(e.ledger) ? { ledger: e.ledger } : {}) };
}

export function applyLedgerNoticeMatch(payload: LedgerNoticePayload, match: LedgerNoticeMatch): { hit: boolean; allDone: boolean } {
	let hit = false;
	for (const it of payload.items) {
		if (match.kind === "ledger" && (it.kind === "due" || it.kind === "overdue" || it.kind === "tomorrow") && it.id === match.id) {
			if (it.state !== match.state) { it.state = match.state; hit = true; }
		} else if (match.kind === "stalled" && it.kind === "stalled" && it.key === match.key && (match.line === undefined || it.line === match.line)) {
			if (it.state !== "cleared") { it.state = "cleared"; hit = true; }
		}
	}
	const actionable = payload.items.filter(it => it.kind !== "waiting");
	return { hit, allDone: actionable.length > 0 && actionable.every(it => "state" in it && Boolean(it.state)) };
}
