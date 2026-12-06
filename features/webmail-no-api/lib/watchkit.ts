// The watch's pure core: one poll turn with a conditional keep-alive request, a baseline of seen ids, and the
// "recover from logout once, then ask the owner" rule. It emits one stable line per genuinely new mail and nothing when
// there is none, so an idle inbox wakes no model and spends no tokens. All I/O is injected (ctx.fetch, ctx.cookieHeader,
// recover), so the test suite drives the whole flow against a fake mail server with no browser and no network.
import { keepalive } from "./session.ts";
import { mapMails, sentList, type Mail, type PostedFile } from "./adapter.ts";
import { type SiteSpec } from "./spec.ts";
import { type Ctx, type SiteConfig } from "./config.ts";
import { type Gateway } from "./gateway.ts";

export type WatchState = {
	seeded: boolean;
	seen: string[];
	maxNum?: number; // high-water mark when ids are numeric: an old mail sliding back into the window is not "new"
	sentSeeded?: boolean;
	seenSentIds?: string[];
	loggedOut: boolean;
	recoverTried: boolean;
	fails: number;
	etag?: string;
	lastModified?: string;
	lastOk?: string;
};

export const initialState = (): WatchState => ({ seeded: false, seen: [], loggedOut: false, recoverTried: false, fails: 0 });

const SEEN_CAP = 2000;
const SENT_SEEN_CAP = 200;
const SENT_PAGE1_LIMIT = 20;
const SENT_BODY_MAX = 8000;
const FAIL_BEFORE_ALERT = 3;
// After an outage the backlog can be large; one thread per mail would flood the channel, so only the newest few get a line
// each and the rest is one summary line (they stay readable through `mail.ts list`).
export const MAX_MAIL_LINES = 10;

const oneLine = (s: string, max = 200): string => s.replace(/\s+/g, " ").trim().slice(0, max);
const mailLine = (m: Mail): string => `mail ${m.id} from=${oneLine(m.from, 80) || "?"}: ${oneLine(m.subject) || "(제목 없음)"}`;

/** `listed`: every mail of the list this poll read (new or not), for the read / replied state sync (postStates). */
export type PollResult = { lines: string[]; mails: Mail[]; sentMails?: Mail[]; listed?: Mail[]; fail?: string; note: string; state: WatchState };

function diffNew(state: WatchState, mails: Mail[]): { fresh: Mail[]; state: WatchState } {
	const ids = mails.map((m) => m.id);
	const numeric = ids.length > 0 && ids.every((id) => /^\d+$/.test(id));
	if (!state.seeded) {
		return { fresh: [], state: { ...state, seeded: true, seen: ids.slice(0, SEEN_CAP), maxNum: numeric ? Math.max(0, ...ids.map(Number)) : undefined } };
	}
	const seen = new Set(state.seen);
	const fresh = mails.filter((m) => !seen.has(m.id) && (numeric && state.maxNum !== undefined ? Number(m.id) > state.maxNum : true)).reverse();
	const nextSeen = [...new Set([...ids, ...state.seen])].slice(0, SEEN_CAP);
	const nextMax = numeric ? Math.max(state.maxNum ?? 0, ...ids.map(Number)) : state.maxNum;
	return { fresh, state: { ...state, seen: nextSeen, maxNum: nextMax } };
}

function onAlive(state: WatchState, now: number, etag?: string, lastModified?: string): WatchState {
	return { ...state, loggedOut: false, recoverTried: false, fails: 0, lastOk: new Date(now).toISOString(), etag: etag ?? state.etag, lastModified: lastModified ?? state.lastModified };
}

// One poll turn. A logged-out poll always fails (`DOTZ_FAIL webmail-login`): the gateway alerts after two in a row and then at most every 12 h,
// and shows the app as disconnected until a poll passes; a watch that went quiet after the first one was never alerted and read as connected.
// `recover` is attempted at most once per logout outage; it returns whether the session came back (real:
// trigger the stored-credential relogin through Aside / the gateway session watch; test: a canned boolean).
// `relogin` exists only on a run the owner approved (다시 연결 in 모니터링, or his yes to the alert: DOTZ_APPROVED=1): the full
// sign-in, second factor included, tried on every logged-out poll it is given, whatever the silent recover did before.
export async function pollOnce(ctx: Ctx, spec: SiteSpec, config: SiteConfig, state: WatchState, recover: () => Promise<boolean>, relogin?: () => Promise<boolean>): Promise<PollResult> {
	return pollStep(ctx, spec, config, state, recover, relogin, 0);
}

async function pollStep(ctx: Ctx, spec: SiteSpec, config: SiteConfig, state: WatchState, recover: () => Promise<boolean>, relogin: (() => Promise<boolean>) | undefined, depth: number): Promise<PollResult> {
	const cookie = await ctx.cookieHeader(spec);
	const ka = await keepalive(ctx, spec, cookie, { etag: state.etag, lastModified: state.lastModified });

	if (ka.status === "notmodified") {
		const alive = onAlive(state, ctx.now(), ka.etag, ka.lastModified);
		const { sent, state: nextState } = await pollSent(ctx, spec, alive);
		return { lines: [], mails: [], ...(sent.length ? { sentMails: sent } : {}), note: "not modified", state: nextState };
	}

	if (ka.status === "error" || ka.status === "rate_limited") {
		const fails = state.fails + 1;
		if (fails >= FAIL_BEFORE_ALERT) return { lines: [], mails: [], fail: "DOTZ_FAIL network", note: ka.note, state: { ...state, fails } };
		return { lines: [], mails: [], note: `transient (${fails}/${FAIL_BEFORE_ALERT}): ${ka.note}`, state: { ...state, fails } };
	}

	if (ka.status === "loggedout") {
		if (depth >= 1) {
			return { lines: [], mails: [], fail: "DOTZ_FAIL webmail-login", note: "logged out, waiting", state: { ...state, loggedOut: true, recoverTried: true } };
		}
		if (relogin) {
			const back = await relogin().catch(() => false);
			if (back) {
				await ctx.sleep(500 + Math.floor(Math.random() * 1000));
				return pollStep(ctx, spec, config, { ...state, loggedOut: false, recoverTried: true }, recover, undefined, depth + 1);
			}
			return { lines: [], mails: [], fail: "DOTZ_FAIL webmail-login", note: "logged out, approved sign-in failed", state: { ...state, loggedOut: true, recoverTried: true } };
		}
		if (!state.recoverTried) {
			const recovered = await recover().catch(() => false);
			if (recovered) {
				await ctx.sleep(500 + Math.floor(Math.random() * 1000));
				return pollStep(ctx, spec, config, { ...state, loggedOut: false, recoverTried: true }, recover, undefined, depth + 1);
			}
			return { lines: [], mails: [], fail: "DOTZ_FAIL webmail-login", note: "logged out, recover failed", state: { ...state, loggedOut: true, recoverTried: true } };
		}
		return { lines: [], mails: [], fail: "DOTZ_FAIL webmail-login", note: "logged out, waiting", state: { ...state, loggedOut: true } };
	}

	const alive = onAlive(state, ctx.now(), ka.etag, ka.lastModified);
	const mails = mapMails(spec, ka.body);
	const { fresh, state: afterInbox } = diffNew(alive, mails);
	const { sent, state: next } = await pollSent(ctx, spec, afterInbox);
	const shown = fresh.slice(-MAX_MAIL_LINES);
	const more = fresh.length - shown.length;
	const lines = [...(more > 0 ? [`mail-backlog ${more}: 이전 새 메일 ${more}통은 목록으로만 볼 수 있어요 (mail.ts list)`] : []), ...shown.map(mailLine)];
	return { lines, mails: shown, ...(sent.length ? { sentMails: sent } : {}), listed: mails, note: `ok ${mails.length} new ${fresh.length}`, state: next };
}

/** Polls ONLY page 1 of `spec.sent` via `sentList(ctx, page1Spec, 20)`: silently seeds on first run, diffs `seenSentIds` (cap 200) later, and absorbs transient failures so inbox polling never breaks. */
export async function pollSent(ctx: Ctx, spec: SiteSpec, state: WatchState): Promise<{ sent: Mail[]; state: WatchState }> {
	if (!spec.sent) return { sent: [], state };
	const s = spec.sent;
	const page1Spec: SiteSpec = {
		...spec,
		sent: {
			...s,
			path: s.path.replaceAll("{page}", "1"),
			...(s.params ? { params: Object.fromEntries(Object.entries(s.params).map(([k, v]) => [k, v.replaceAll("{page}", "1")])) } : {}),
			...(s.body ? { body: s.body.replaceAll("{page}", "1") } : {}),
		},
	};
	let mails: Mail[];
	try {
		mails = await sentList(ctx, page1Spec, SENT_PAGE1_LIMIT);
	} catch (error) {
		ctx.log(`watch ${spec.site}: sent poll failed (${(error as Error).message})`);
		return { sent: [], state };
	}
	const ids = mails.map((m) => m.id);
	if (!state.sentSeeded) {
		return { sent: [], state: { ...state, sentSeeded: true, seenSentIds: ids.slice(0, SENT_SEEN_CAP) } };
	}
	const seen = new Set(state.seenSentIds ?? []);
	const fresh = mails.filter((m) => !seen.has(m.id)).reverse();
	const nextSeen = [...new Set([...ids, ...(state.seenSentIds ?? [])])].slice(0, SENT_SEEN_CAP);
	return { sent: fresh, state: { ...state, sentSeeded: true, seenSentIds: nextSeen } };
}

const sentAtIso = (time: string): string | undefined => {
	const t = time.trim();
	if (!t) return undefined;
	const ms = /^\d{10}$/.test(t) ? Number(t) * 1000 : /^\d{13}$/.test(t) ? Number(t) : Date.parse(t);
	return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
};

/** Posts newly observed page-1 sent items to `/api/mail` (`direction: "out"`) so dotz tracks externally sent webmails immediately. */
export async function postSentToGateway(gw: Gateway, site: string, sent: readonly Mail[], log: (s: string) => void, opts?: { from?: string; readBody?: (m: Mail) => Promise<{ body?: string } | undefined> }): Promise<number> {
	let posted = 0;
	for (const m of sent) {
		try {
			const detail = opts?.readBody ? await opts.readBody(m).catch((error) => (log(`watch ${site}: sent mail ${m.id} body not read (${(error as Error).message})`), undefined)) : undefined;
			const at = sentAtIso(m.time);
			const body = detail?.body ? detail.body.slice(0, SENT_BODY_MAX) : undefined;
			await gw("POST", "/api/mail", {
				source: site,
				id: m.id,
				direction: "out",
				from: opts?.from ?? "",
				...(m.to ? { to: oneLine(m.to, 500) } : {}),
				subject: oneLine(m.subject, 300) || "(제목 없음)",
				...(at ? { at } : {}),
				...(body ? { body } : {}),
			});
			posted++;
		} catch (error) {
			log(`watch ${site}: sent mail ${m.id} not posted to the gateway (${(error as Error).message})`);
		}
	}
	return posted;
}

// Hands each new mail to the gateway (POST /api/mail, docs/custom-plugins.md "Posting a mail"): the gateway opens its thread
// and its web conversation `mail:<site>-<id>` and gives the orchestrator one turn for it, so a web reply there is gated like a
// Discord thread message. A mail the gateway did not take (gateway off, or one without /api/mail) keeps its stdout line, which
// wakes the orchestrator the old way. Returns the lines still to print.
export async function postToGateway(gw: Gateway, site: string, res: Pick<PollResult, "lines" | "mails">, log: (s: string) => void, describe?: (m: Mail) => Promise<{ body?: string; html?: string; attachments?: PostedFile[] }>): Promise<string[]> {
	const posted = new Set<string>();
	for (const m of res.mails) {
		try {
			const more = describe ? await describe(m).catch((error) => (log(`watch ${site}: mail ${m.id} body and files not read (${(error as Error).message})`), {})) : {};
			await gw("POST", "/api/mail", { source: site, id: m.id, from: oneLine(m.from, 300), subject: oneLine(m.subject, 300) || "(제목 없음)", ...more, wake: true });
			posted.add(m.id);
		} catch (error) {
			log(`watch ${site}: mail ${m.id} not posted to the gateway, waking by line (${(error as Error).message})`);
		}
	}
	return res.lines.filter((l) => !(l.startsWith("mail ") && posted.has(l.slice(5).split(" ")[0])));
}

// The mailbox's own read / replied state of every listed mail, in one POST /api/mail/state per poll: the gateway marks a mail read in dotz
// once the site says it was read (read on the site or another client) and 답장함 once the site says he replied, for the mails it holds
// (the rest are ignored there). Only clearly-true states are sent; an unread mail is left as dotz has it. A failure is logged, never fatal.
export async function postStates(gw: Gateway, site: string, res: Pick<PollResult, "listed">, log: (s: string) => void): Promise<void> {
	const items = (res.listed ?? []).filter((m) => m.read || m.replied).slice(0, 500).map((m) => ({ id: m.id, ...(m.read ? { read: true } : {}), ...(m.replied ? { replied: true } : {}) }));
	if (!items.length) return;
	await gw("POST", "/api/mail/state", { source: site, items }).catch((error) => log(`watch ${site}: read state not sent to the gateway (${(error as Error).message})`));
}
