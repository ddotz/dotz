// Sending an approved draft. Routed by the mail's source: the mail CLI replies to that mail id; a webmail-no-api site goes through
// that feature's own draft/approve/send commands; anything else is refused with a plain message (the user sends it by hand).
// Comment replies are not sent from here (the youtube-instagram job flow posts them). The runner is injected.
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { MailSearch } from "../../../hub/comments/mail-match.ts";
import { log } from "../../../hub/config.ts";
import { movedOn } from "../../../hub/mail-reconcile.ts";
import { addressKey, ownAddresses, subjectKey } from "../../../hub/mail-state.ts";
import { msg } from "../../../hub/i18n.ts";
import { type AppRaw, readAppsFile } from "../../../hub/integrations.ts";
import { addressesOf } from "../../../hub/reply-draft.ts";
import { maskSecrets } from "../../../hub/public-scrub.ts";
import { loadPlugins, pluginNeedsAccount, pluginReply, pluginRepliesWithFiles, pluginsLoaded, pluginsReply } from "../../../hub/plugins.ts";
import { withoutRuntimeWarnings } from "../../../hub/tool-output.ts";
import { parseThread } from "../../../hub/zele.ts";
import { dataDir } from "./settings.ts";
import { recipientList } from "./recipients.ts";
import { stagedFiles } from "./staged.ts";
import { answerDraftById, patchDraft, type DraftRec } from "./store.ts";
import { realRunner, type Runner, type RunResult } from "./tone.ts";

/** Where a send left the mail: it went out, it surely did not, or it may have (design 1.5). */
export type Sent = "yes" | "no" | "maybe";
/** A send's result. `message` is the owner's plain Korean line; `code` the reason code of design 2.2 (hub/reply-reasons.ts) with its `vars`.
 *  `sent` absent (an injected sender that does not say) reads as "yes" when ok, else "maybe". */
export type SendOutcome = { ok: boolean; message: string; sent?: Sent; code?: string; vars?: Record<string, string | number> };

const WEBMAIL_MAIL = join(import.meta.dir, "..", "..", "webmail-no-api", "bin", "mail.ts");
const MANUAL = "이 메일은 여기서 보낼 수 없어서 직접 보내야 해요. 초안은 위에 있는 글을 그대로 쓰면 돼요";

// zele refuses a reply unless `zele mail read <id>` ran first and showed the latest message of the thread; --to overrides the recipients
// (one address or a comma list) and --cc adds 참조.
// `--account` is always passed when the mail's account is known: with two zele accounts every command without it ends in "Multiple accounts matched".
const valueArgv = (flag: string, value: string): string[] => (value.startsWith("-") ? [`${flag}=${value}`] : [flag, value]);
const accountArgv = (account?: string): string[] => (account ? valueArgv("--account", account) : []);
const mailIdArgv = (mailId: string): string[] => (mailId.startsWith("-") ? ["--", mailId] : [mailId]);
export const readArgv = (mailId: string, account?: string): string[] => ["zele", "mail", "read", ...mailIdArgv(mailId), ...accountArgv(account)];
// zele takes `--to` / `--cc` as bare addresses split on commas: "Kim <kim@x>" would be written as the address itself (and a name with a comma split in two,
// which ends in "API call failed: Error: Invalid"). A value that is already a bare address or a list of them, or has no address at all, goes as it is.
const bareList = (list: string): string => (list.split(",").every(p => /^[^\s<>"]+$/.test(p.trim())) ? list : addressesOf(list).join(", ") || list);
const ccArgv = (cc: readonly string[]): string[] => (cc.length ? valueArgv("--cc", bareList(cc.join(", "))) : []);
const attachArgv = (files: readonly string[]): string[] => files.flatMap(f => valueArgv("--attach", f));
// A new mail (hub/mail-cli.ts compose): no mail to answer, so no `mail read` first.
export const sendArgv = (to: string, subject: string, body: string, files: string[] = [], cc: string[] = [], account?: string): string[] => ["zele", "mail", "send", ...accountArgv(account), ...valueArgv("--to", bareList(to)), ...valueArgv("--subject", subject), ...ccArgv(cc), ...valueArgv("--body", body), ...attachArgv(files)];
export const replyArgv = (mailId: string, to: string, body: string, files: string[] = [], cc: string[] = [], account?: string): string[] => ["zele", "mail", "reply", ...mailIdArgv(mailId), ...accountArgv(account), ...valueArgv("--to", bareList(to)), ...ccArgv(cc), ...valueArgv("--body", body), ...attachArgv(files)];

// The zele account a mail belongs to: the one the draft recorded, else the one the stored mail came to (mail-conversations.json, read as plain
// data so the CLI process needs no gateway), else the account of the app instance (custom/apps.json filter.account). A new mail takes the account
// of the mail it follows. Never guessed: settleAccount goes on from here with what zele itself can tell.
type StoredMail = { key?: string; source?: string; account?: string; to?: string; cc?: string; subject?: string; at?: string; dir?: string; id?: string; card?: unknown; reply?: string; sentAt?: string };
let storedMailsCache: { id: string; byKey: Map<string, StoredMail>; list: StoredMail[] } | undefined;

function storedMails(): StoredMail[] | undefined {
	const file = join(dataDir(), "mail-conversations.json");
	try {
		const st = statSync(file, { bigint: true });
		const id = `${file}|${st.ino}|${st.mtimeNs}|${st.size}`;
		if (storedMailsCache?.id === id) return storedMailsCache.list;
		const all: unknown = JSON.parse(readFileSync(file, "utf8"));
		if (!Array.isArray(all)) throw new Error("not a list");
		const list = all as StoredMail[];
		const byKey = new Map<string, StoredMail>();
		for (const r of list) if (r?.key) byKey.set(r.key, r);
		storedMailsCache = { id, byKey, list };
		return list;
	} catch (e) {
		storedMailsCache = undefined;
		if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
		console.error(`reply draft: stored mails not read: ${(e as Error).message}`);
		return undefined;
	}
}
const storedMail = (ref: string): StoredMail | undefined => {
	const list = storedMails();
	if (!list) return undefined;
	return storedMailsCache?.list === list ? storedMailsCache.byKey.get(ref) : list.find(r => r.key === ref);
};
export const mailAccountOf = (ref: string): string | undefined => storedMail(ref)?.account || undefined;
export const mailRepliedAlready = (ref: string, manualAfter?: string): boolean => {
	const m = storedMail(ref);
	if (m?.reply !== "replied") return false;
	if (!manualAfter) return true;
	if (!m.sentAt) return false;
	const a = Date.parse(m.sentAt), b = Date.parse(manualAfter);
	return !Number.isNaN(a) && !Number.isNaN(b) ? a > b : m.sentAt > manualAfter;
};
// A draft's `app` is its tone profile (`mail`), so a category mail (source orders = instance mail-orders) finds its instance by the source. `zele` is the
// whole mailbox, not a category: an instance with that source says nothing about which account one mail came to.
export function appAccountOf(app: string, source?: string): string | undefined {
	const apps = readAppsFile(dataDir());
	const own = apps[app]?.filter?.account?.trim();
	if (own || !source || source === "zele") return own || undefined;
	const named = new Set(Object.values(apps).flatMap(a => (!a.deleted && a.filter?.source?.trim().toLowerCase() === source.toLowerCase() && a.filter.account?.trim() ? [a.filter.account.trim()] : [])));
	return named.size === 1 ? [...named][0] : undefined;
}
type AccountRec = Pick<DraftRec, "account" | "compose" | "ref" | "app"> & Partial<Pick<DraftRec, "source" | "origin">>;
const originAccount = (rec: AccountRec) => (rec.origin?.kind === "mail" ? mailAccountOf(rec.origin.id) : undefined);
// A new mail of a category instance with no account of its own: the one account its stored mails came to, else the account of the one whole mailbox
// instance (no category, no narrowing; the built-in mail counts until it is deleted). Anything less settles nothing. Only for a new mail: a received one
// has better evidence (the thread opens on its account).
function categoryAccountOf(app: string): string | undefined {
	const apps = readAppsFile(dataDir());
	const category = apps[app]?.filter?.source?.trim().toLowerCase();
	if (!category || category === "zele") return undefined;
	const mails = storedMails();
	if (!mails) return undefined;
	const came = new Set(mails.flatMap(r => (r.source?.toLowerCase() === category && r.account ? [r.account] : [])));
	if (came.size) return came.size === 1 ? [...came][0] : undefined;
	const whole = (id: string, a: AppRaw) => !a.deleted && (id === "mail" || a.app === "mail") && [undefined, "", "zele"].includes(a.filter?.source?.trim().toLowerCase()) && !a.filter?.conv && !a.filter?.text && !a.filter?.data && !a.filter?.watches && !a.watches;
	const boxes = Object.entries<AppRaw>({ mail: {}, ...apps }).filter(([id, a]) => whole(id, a));
	return boxes.length === 1 ? boxes[0]![1].filter?.account?.trim() || undefined : undefined;
}
export const zeleAccountOf = (rec: AccountRec): string | undefined => rec.account || (rec.compose ? originAccount(rec) : mailAccountOf(rec.ref)) || appAccountOf(rec.app, rec.source) || (rec.compose ? categoryAccountOf(rec.app) : undefined);

// The one logged-in account the stored mail was addressed to: all an older stored mail, with no account of its own, can tell.
function addressedLogin(rec: Pick<DraftRec, "ref">, logins: string[]): string | undefined {
	const toKeys = new Set(addressesOf(storedMail(rec.ref)?.to).map(a => addressKey(a)));
	if (!toKeys.size) return undefined;
	const hits = logins.filter(a => toKeys.has(addressKey(a)));
	return hits.length === 1 ? hits[0] : undefined;
}

const ADDRESS = /[\w.+-]+@[\w-]+\.[\w.-]+/g;
const LOGINS_TTL_MS = 5 * 60_000;
type Run = { code: number; stdout: string; stderr: string };
let loginsCache: { at: number; run: Run } | undefined;
const whoami = async (run: Runner): Promise<Run> => {
	if (run === realRunner && loginsCache && Date.now() - loginsCache.at < LOGINS_TTL_MS) return loginsCache.run;
	const r = await run(["zele", "whoami"]).catch(e => ({ code: 1, stdout: "", stderr: String(e) }));
	if (run === realRunner && r.code === 0) loginsCache = { at: Date.now(), run: r };
	return r;
};
const loginsIn = (stdout: string): string[] => [...new Set(stdout.match(ADDRESS) ?? [])];
export const zeleLogins = async (run: Runner): Promise<string[]> => {
	const r = await whoami(run);
	return r.code === 0 ? loginsIn(r.stdout) : [];
};
// Category mails are posted as "<thread id>.<message count>"; a source `zele` already posts the thread id.
export const threadIdOf = (source: string, id: string): string => (source === "zele" ? id : id.replace(/\.\d+$/, ""));
const threadOf = (rec: DraftRec) => threadIdOf(rec.source, rec.mailId);
/**
 * The account a send goes through. With several accounts and no record of it: the one account the stored mail was addressed to, else the one
 * account that can open the thread (`found`: it came from the logins, not from a record, so no card showed it). `several` = they are named and
 * none could be settled; with one account zele needs no choice.
 */
export async function settleAccount(rec: DraftRec, run: Runner): Promise<{ account?: string; found?: true; several?: string[]; blocked?: SendOutcome }> {
	const known = zeleAccountOf(rec);
	if (known) return { account: known };
	const asked = await whoami(run);
	if (asked.code !== 0) return { blocked: told(asked, "메일 계정을 확인하지 못해서 보내지 않았어요: ", beforeReply) };
	const logins = loginsIn(asked.stdout);
	if (logins.length < 2) return {};
	if (rec.compose) return { several: logins };
	const addressed = addressedLogin(rec, logins);
	if (addressed) return { account: addressed, found: true };
	const probed = await Promise.all(logins.map(async a => ({ account: a, seen: await run(readArgv(threadOf(rec), a)) })));
	const holders: string[] = [];
	const unread: Run[] = [];
	for (const { account: a, seen } of probed) {
		if (seen.code === 0) holders.push(a);
		else unread.push(seen);
	}
	if (holders.length === 1) return { account: holders[0], found: true };
	const raws = unread.map(r => withoutRuntimeWarnings(r.stderr).trim() || r.stdout.trim());
	if (!holders.length && raws.every(raw => beforeReply(raw).code === "offline")) return { blocked: told(unread[0]!, "어느 계정 것인지 확인하지 못해서 보내지 않았어요: ", beforeReply) };
	return { several: logins };
}

// Whether a mail of this source goes out through a zele account, so several accounts leave a choice: zele itself and a plugin that says so (needsAccount).
// Any other plugin sends from its own mailbox, however many accounts zele has here: nothing can be asked of it, and holding its draft would stop a mail that goes out fine.
export async function sendsThroughZele(source: string): Promise<boolean> {
	if (source === "zele") return true;
	if (webmailSite(source)) return false;
	if (!pluginsLoaded()) await loadPlugins(dataDir());
	return pluginNeedsAccount(source);
}

// A webmail-no-api site: "webmail:<site>" (a new mail composed for it), or the plain site name its watch posts as the mail's `source`
// (features/webmail-no-api/lib/watchkit.ts postToGateway) when this install onboarded that site.
export const webmailSite = (source: string): string | undefined =>
	/^webmail[:/]([a-z0-9-]+)$/.exec(source)?.[1] ?? (/^[a-z0-9][a-z0-9-]{0,39}$/.test(source) && existsSync(join(dataDir(), "custom", "webmail", source, "spec.json")) ? source : undefined);

// The text of one mail for the gateway offer: zele reads it by id, a webmail-no-api site through its own read command; any other source has none
// unless it names a zele account.
export async function readMailBody(source: string, id: string, run: Runner, account?: string): Promise<string | undefined> {
	const site = webmailSite(source);
	// Any other source reads through zele only when its mail app names an account and zele is installed (`zele mail read` does not mark mail read).
	const viaZele = source === "zele" || (!site && !!account && !!Bun.which("zele"));
	const argv = site ? ["bun", WEBMAIL_MAIL, site, "read", id] : viaZele ? readArgv(threadIdOf(source, id), account) : undefined;
	if (!argv) return undefined;
	const r = await run(argv);
	return r.code === 0 && r.stdout.trim() ? r.stdout : undefined;
}

// Up to 5 earlier mails from one sender, one line each (`<date> <subject>: <snippet>`), the thread being drafted left out. Read-only (zele mail search).
const HISTORY_MAX = 5, HISTORY_SNIPPET = 200;
export async function senderHistory(search: MailSearch, address: string, account?: string, thread?: string): Promise<string[]> {
	const items = await search.search(`from:${address}`, account);
	return items.filter(m => m.id !== thread).slice(0, HISTORY_MAX).map(m => `${m.date ?? ""} ${m.subject}: ${m.snippet.replace(/\s+/g, " ").trim().slice(0, HISTORY_SNIPPET)}`.trim());
}

// hub/zele.ts (also behind mail-match.ts) loads only here: it reads config.json on import, and the onboard CLIs that reach this file run before one exists.
export const zeleHistory = async (address: string, account?: string, thread?: string): Promise<string[]> => {
	if (!Bun.which("zele")) return [];
	const [{ zeleMailSearch }, { zeleAccounts }] = await Promise.all([import("../../../hub/comments/mail-match.ts"), import("../../../hub/zele.ts")]);
	return senderHistory(zeleMailSearch(zeleAccounts), address, account, thread);
};

// Whether a mail source can send the files staged for a draft: zele can (`mail reply --attach`), a webmail-no-api site cannot (its adapter only saves a text draft),
// another source only when its custom plugin says so (hub/plugins.ts repliesWithFiles; docs/custom-plugins.md).
export const canAttach = (source: string): boolean => source === "zele" || (!webmailSite(source) && pluginRepliesWithFiles(source));

type Verdict = { sent: Sent; code: string };
const fail = (message: string, code: string): SendOutcome => ({ ok: false, message, sent: "no", code });
const done = (message: string): SendOutcome => ({ ok: true, message, sent: "yes" });
// The tool's own words (English, often with stack lines) never reach the owner: they go to the log, and the owner reads one short reason.
const LOGIN_LOST = /invalid_grant|token.*(expired|revoked)|not (logged|signed) in|unauthori[sz]ed|\b401\b|re-?auth/i;
const OFFLINE = /ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|fetch failed|network|socket hang up|offline/i;
const spoken = (raw: string): string => raw.split("\n").filter(l => !/^\s*at\s/.test(l)).join("\n").replace(/:\d+:\d+\b/g, "");
export const sendReasonKey = (raw: string): keyof ReturnType<typeof msg>["sendFail"] => {
	const said = spoken(raw);
	return LOGIN_LOST.test(said) ? "login" : OFFLINE.test(said) ? "offline" : "other";
};
// A failed tool run: its raw words go to the log, the owner reads `lead` and one short reason, and `judge` says where the mail is.
function told(r: { stdout: string; stderr: string }, lead: string, judge: (raw: string) => Verdict): SendOutcome {
	const raw = (withoutRuntimeWarnings(r.stderr).trim() || r.stdout.trim()).slice(0, 2000);
	if (raw) log(`reply draft: mail tool failed: ${raw}`);
	return { ok: false, message: `${lead}${msg().sendFail[sendReasonKey(raw)]}`, ...judge(raw) };
}

// The mail table of design 2.3. Only words that show nothing left are "no"; whatever else a failed `zele mail send|reply` says, the mail may have gone out.
const NO_CONNECT = /ENOTFOUND|ECONNREFUSED|EAI_AGAIN|ENETUNREACH|Unable to connect/i;
const CUT = /ECONNRESET|ETIMEDOUT|socket hang up|fetch failed|timed? ?out/i;
const STALE = /newer message|latest message|new messages? (?:in|on) (?:the|this) thread|read (?:it|the thread) first/i;
const BAD_RECIPIENT = /recipient|invalid (?:to|address|email)|address.{0,20}invalid/i;
const REFUSED = /\b4\d\d\b|\bInvalid\b|Bad Request|Forbidden|not allowed|rejected|\b552\b|too (?:large|big)|size (?:exceeds|limit)/i;
const PLUGIN_REJECTED = /\bInvalid threadId\b|API call failed:\s*Error:\s*Invalid\b|Invalid id value/i;
const ACCOUNT_AMBIGUOUS = /\bMultiple accounts matched\b/i;
const BEFORE_SEND = /\bModule not found\b|\bCannot find (?:module|package)\b|\bERR_MODULE_NOT_FOUND\b|\bcommand not found\b|\bspawn\b[^\n]*\b(?:ENOENT|EACCES)\b|\b(?:ENOENT|EACCES):\s*no such file|\bSyntaxError\b|\bunknown option\b|\bmissing required (?:argument|option)\b/i;
function zeleVerdict(said: string): Verdict {
	const raw = spoken(said);
	if (LOGIN_LOST.test(raw)) return { sent: "no", code: "login_expired" };
	if (NO_CONNECT.test(raw)) return { sent: "no", code: "offline" };
	if (ACCOUNT_AMBIGUOUS.test(raw)) return { sent: "no", code: "account_needed" };
	if (BEFORE_SEND.test(raw)) return { sent: "no", code: "tool_before_send" };
	if (CUT.test(raw)) return { sent: "maybe", code: "net_cut" };
	if (STALE.test(raw)) return { sent: "no", code: "stale" };
	if (BAD_RECIPIENT.test(raw)) return { sent: "no", code: "recipient_invalid" };
	if (REFUSED.test(raw)) return { sent: "no", code: "rejected" };
	return { sent: "maybe", code: "unknown" };
}
// `zele mail read` before the reply: nothing was sent whatever it says.
const beforeReply = (raw: string): Verdict => ({ sent: "no", code: LOGIN_LOST.test(raw) ? "login_expired" : NO_CONNECT.test(raw) || CUT.test(raw) ? "offline" : "tool_before_send" });
const toolBeforeSend = (): Verdict => ({ sent: "no", code: "tool_before_send" });

// `mail.ts send` of a webmail-no-api site: its exit code says where the mail is (0 sent, 1 not sent, 2 not approved, 3 may have been sent, 4 login
// expired); its `DOTZ_SEND` line names the reason within that class. A line that contradicts the exit code is not believed.
const WEBMAIL_EXIT: Record<number, Verdict> = { 1: { sent: "no", code: "tool_before_send" }, 2: { sent: "no", code: "not_approved" }, 4: { sent: "no", code: "login_expired" } };
function webmailVerdict(r: { code: number; stdout: string }): Verdict & { vars?: Record<string, string | number> } {
	const byExit = WEBMAIL_EXIT[r.code] ?? { sent: "maybe", code: "unknown" };
	const line = [...r.stdout.matchAll(/^DOTZ_SEND (\{.*\})$/gm)].at(-1)?.[1];
	try {
		const said = line ? (JSON.parse(line) as { sent?: unknown; code?: unknown; vars?: Record<string, string | number> }) : undefined;
		if (said?.sent === byExit.sent && typeof said.code === "string") return { sent: byExit.sent, code: said.code, ...(said.vars ? { vars: said.vars } : {}) };
	} catch (e) {
		log(`reply draft: webmail send line not read: ${(e as Error).message}`);
	}
	return byExit;
}

async function discardWebmail(run: Runner, site: string, id: string): Promise<void> {
	const gone = await run(["bun", WEBMAIL_MAIL, site, "discard", id]);
	if (gone.code !== 0) log(`reply draft: webmail draft ${id} not discarded: ${(gone.stderr || gone.stdout).trim().slice(0, 500)}`);
}

const vanishedFile = (files: readonly { name: string; path: string }[]): SendOutcome | undefined => {
	const gone = files.find(f => !existsSync(f.path));
	return gone && { ...fail(`첨부 파일 '${gone.name}'이(가) 사라져서 보내지 않았어요. 파일을 다시 붙여 주세요`, "attach_missing"), vars: { name: gone.name } };
};

/** What a zele reply draft's thread did since the draft was made (batch 1 RS-1, hub/mail-reconcile.ts movedOn): the owner answered it, a newer mail came, or
 * neither; `unread` carries the read that failed. A send refuses on `moved` and on `unread`; a 되돌리기 refuses on `moved` only. */
export async function threadMoved(rec: DraftRec, run: Runner, account?: string): Promise<{ moved?: "answered" | "newer"; unread?: RunResult }> {
	const seen = await run(readArgv(rec.mailId, account));
	if (seen.code !== 0) return { unread: seen };
	const thread = parseThread(seen.stdout);
	if (!thread.length) return {};
	const moved = movedOn(thread, ownAddresses([...(account ? [account] : []), ...(await zeleLogins(run))]), rec.created);
	return moved ? { moved } : {};
}
export type WebmailSentItem = { id: string; to?: string; subject: string; time: string };
export type WebmailSentReader = (site: string) => Promise<WebmailSentItem[]>;
export type DuplicateCheckOpts = { run?: Runner; account?: string; skipLocal?: boolean; skipChannel?: boolean; webmailSent?: WebmailSentReader };

const AGO_UNIT = { m: 60_000, h: 3_600_000, d: 86_400_000 } as const;
const AGO_AGE = /^(?:(just now)|(\d{1,3})([mhd]) ago)$/i;
function mailTimeAfter(raw: unknown, sinceMs: number, cutoff: number): number | undefined {
	if (typeof raw !== "string" && typeof raw !== "number") return undefined;
	const t = String(raw).trim();
	if (!t) return undefined;
	if (/^\d{10}$/.test(t)) return Number(t) * 1000 >= cutoff ? Number(t) * 1000 : undefined;
	if (/^\d{13}$/.test(t)) return Number(t) >= cutoff ? Number(t) : undefined;
	const ago = AGO_AGE.exec(t);
	if (ago) {
		const ms = ago[1] ? Date.now() : Date.now() - Number(ago[2]) * AGO_UNIT[ago[3]!.toLowerCase() as keyof typeof AGO_UNIT];
		return ms >= sinceMs - 60_000 ? ms : undefined;
	}
	const parsed = Date.parse(t);
	return Number.isFinite(parsed) && parsed >= cutoff ? parsed : undefined;
}
function loadWebmailSentSpec(site: string): { hasSent: boolean; hasTo: boolean } {
	try {
		const spec = JSON.parse(readFileSync(join(dataDir(), "custom", "webmail", site, "spec.json"), "utf8")) as { sent?: { fields?: { to?: string } } };
		return { hasSent: Boolean(spec?.sent), hasTo: Boolean(spec?.sent?.fields?.to) };
	} catch {
		// Missing or unreadable site spec means no configured sent folder.
		return { hasSent: false, hasTo: false };
	}
}
/** Reads page 1 of a webmail site's sent folder (1 HTTP GET only, never paginates). */
export async function readWebmailSentPage1(site: string): Promise<WebmailSentItem[]> {
	const [{ loadSpec, liveCtx }, { sentList }, { cookieHeaderFromAside }] = await Promise.all([
		import("../../webmail-no-api/lib/config.ts"),
		import("../../webmail-no-api/lib/adapter.ts"),
		import("../../webmail-no-api/lib/cookies.ts"),
	]);
	const spec = loadSpec(site);
	if (!spec?.sent) return [];
	const s = spec.sent;
	const page1Spec = {
		...spec,
		sent: {
			...s,
			path: s.path.replaceAll("{page}", "1"),
			...(s.params ? { params: Object.fromEntries(Object.entries(s.params).map(([k, v]) => [k, v.replaceAll("{page}", "1")])) } : {}),
			...(s.body ? { body: s.body.replaceAll("{page}", "1") } : {}),
		},
	};
	return await sentList(liveCtx(cookieHeaderFromAside), page1Spec, 15);
}
function parseZeleSearch(stdout: string): { id?: string; subject?: string; date?: string }[] {
	try {
		const parsed = Bun.YAML.parse(stdout.normalize("NFC")) as { items?: unknown } | unknown[] | null;
		const items = Array.isArray(parsed) ? parsed : parsed && typeof parsed === "object" && Array.isArray(parsed.items) ? parsed.items : [];
		return items.filter((x): x is { id?: string; subject?: string; date?: string } => typeof x === "object" && x !== null);
	} catch {
		// Fake/empty runner output or unparseable YAML yields no hits.
		return [];
	}
}
/** Checks local mail history and (when live/mocked) channel sent folder before sending compose or webmail drafts; returns `{ at }` if already sent outside dotz. */
export async function checkExternalDuplicate(rec: Pick<DraftRec, "id" | "kind" | "source" | "compose" | "mailId" | "ref" | "account" | "app" | "origin" | "to" | "cc" | "subject" | "created" | "item">, opts: DuplicateCheckOpts = {}): Promise<{ at?: string } | undefined> {
	const site = webmailSite(rec.source);
	if (rec.kind !== "mail" || (!rec.compose && !site)) return undefined;
	const createdMs = Date.parse(rec.created);
	if (!Number.isFinite(createdMs)) return undefined;
	const cutoff = Math.floor(createdMs / 1000) * 1000;
	const fallbackTo = !rec.compose ? (storedMail(rec.ref) as { from?: string } | undefined)?.from ?? rec.item?.from ?? "" : "";
	const recAddrs = new Set([...addressesOf(rec.to?.trim() ? rec.to : fallbackTo), ...(rec.cc ?? []).flatMap(addressesOf)].map(a => addressKey(a)).filter(Boolean));
	if (!recAddrs.size) return undefined;
	const rawSubj = rec.subject ?? (!rec.compose ? storedMail(rec.ref)?.subject ?? rec.item?.subject : undefined) ?? "";
	const subKey = subjectKey(rawSubj);
	const wantSubj = subKey && subKey !== "(제목 없음)" ? subKey : "";

	if (!opts.skipLocal) {
		for (const r of storedMails() ?? []) {
			if (r.dir !== "out" || (r.id?.startsWith("compose-") && !r.card)) continue;
			const rAt = Date.parse(r.at ?? "");
			if (!Number.isFinite(rAt) || rAt < cutoff) continue;
			const rAddrs = [...addressesOf(r.to ?? ""), ...addressesOf(r.cc ?? "")].map(addressKey).filter(Boolean);
			if (!rAddrs.some(a => recAddrs.has(a))) continue;
			const keyHit = !rec.compose && (r.key === rec.ref || r.id === rec.mailId);
			const subjHit = Boolean(wantSubj) && subjectKey(r.subject ?? "") === wantSubj;
			if (keyHit || subjHit) return { at: r.at };
		}
	}

	if (opts.skipChannel) return undefined;
	if (rec.compose && rec.source === "zele" && opts.run && wantSubj) {
		const addr = [...recAddrs][0]!;
		const after = new Date(createdMs - 86_400_000).toISOString().slice(0, 10).replaceAll("-", "/");
		const res = await opts.run(["zele", "mail", "search", `in:sent to:${addr} after:${after}`, "--limit", "15", ...accountArgv(opts.account ?? zeleAccountOf(rec))]).catch(e => { log(`reply draft: pre-send sent search failed: ${(e as Error).message}`); return undefined; });
		if (res?.code === 0 && res.stdout.trim()) {
			for (const m of parseZeleSearch(res.stdout)) {
				const ts = mailTimeAfter(m.date, createdMs, cutoff);
				if (ts !== undefined && subjectKey(String(m.subject ?? "")) === wantSubj) return { at: new Date(ts).toISOString() };
			}
		}
	}
	if (site) {
		const specInfo = loadWebmailSentSpec(site);
		if (specInfo.hasSent && (opts.webmailSent || opts.run === realRunner)) {
			try {
				const sent = await (opts.webmailSent ?? readWebmailSentPage1)(site);
				for (const m of sent) {
					const ts = mailTimeAfter(m.time, createdMs, cutoff);
					if (ts === undefined) continue;
					const mAddrs = m.to ? addressesOf(m.to).map(addressKey).filter(Boolean) : [];
					if (m.to?.trim() || specInfo.hasTo) {
						if (!mAddrs.some(a => recAddrs.has(a))) continue;
					}
					if ((wantSubj && subjectKey(m.subject) === wantSubj) || (!rec.compose && !wantSubj && mAddrs.some(a => recAddrs.has(a)))) {
						return { at: new Date(ts).toISOString() };
					}
				}
			} catch (e) {
				log(`reply draft: pre-send webmail sent check failed for ${site}: ${(e as Error).message}`);
			}
		}
	}
	return undefined;
}

export async function sendWith(rec: DraftRec, run: Runner, opts?: { precheckedLocal?: boolean; webmailSent?: WebmailSentReader }): Promise<SendOutcome> {
	if (rec.kind !== "mail") return fail(MANUAL, "manual_only");
	if (!opts?.precheckedLocal) {
		const localDup = await checkExternalDuplicate(rec, { skipChannel: true });
		if (localDup) {
			answerDraftById(rec.id, { at: localDup.at, how: "external" });
			return fail("이미 외부에서 보낸 메일이에요", "stale");
		}
	}
	const files = stagedFiles(rec.id), cc = rec.cc ?? [];
	if (rec.source !== "zele" && !webmailSite(rec.source) && !pluginsLoaded()) await loadPlugins(dataDir());
	if (files.length && !canAttach(rec.source)) return fail("이 메일은 첨부파일을 보낼 수 없어서 보내지 않았어요. 첨부를 빼거나 직접 보내야 해요", "cannot_attach");
	// This site's adapter saves a text draft with one recipient and no 참조: sending it would drop the rest without a word.
	if (webmailSite(rec.source) && (cc.length || recipientList(rec.to).length > 1))
		return fail("이 웹메일은 참조나 여러 받는 사람에게 보낼 수 없어요. 받는 사람을 한 명만 남기고 참조를 비우면 보내요", "webmail_recipients");
	const settled = (await sendsThroughZele(rec.source)) ? await settleAccount(rec, run) : {};
	if (settled.blocked) return settled.blocked;
	if (settled.several) return fail(`메일 계정이 ${settled.several.join(", ")} 여러 개인데 이 메일이 어느 계정 것인지 알 수 없어서 보내지 않았어요. 초안은 그대로 있어요`, "account_needed");
	const account = settled.account;
	if (settled.found && account) {
		patchDraft(rec.id, { account });
		return fail(`보내는 메일 계정을 ${account}(으)로 정했어요. 카드에서 계정을 확인하고 다시 보내 주세요`, "changed");
	}
	const channelDup = await checkExternalDuplicate(rec, { run, account, skipLocal: true, webmailSent: opts?.webmailSent });
	if (channelDup) {
		answerDraftById(rec.id, { at: channelDup.at, how: "external" });
		return fail("이미 외부에서 보낸 메일이에요", "stale");
	}
	if (rec.compose && rec.source === "zele") {
		const vanished = vanishedFile(files);
		if (vanished) return vanished;
		const r = await run(sendArgv(rec.to, rec.subject ?? "", rec.body, files.map(f => f.path), cc, account));
		return r.code === 0 ? done(`${rec.to}에게 메일을 보냈어요`) : told(r, "보내지 못했어요: ", zeleVerdict);
	}
	if (rec.source === "zele") {
		const seen = await threadMoved(rec, run, account);
		if (seen.unread) return told(seen.unread, "보내기 전에 메일을 읽지 못해서 보내지 않았어요: ", beforeReply);
		if (seen.moved === "answered") return fail("이미 이 메일에 답했어요. 이 초안은 보내지 않았어요", "stale");
		if (seen.moved === "newer") return fail("그사이 새 메일이 와서 이 초안은 낡았어요. 보내지 않았어요. 다시 초안을 만들어야 해요", "stale");
		const vanished = vanishedFile(files);
		if (vanished) return vanished;
		const r = await run(replyArgv(rec.mailId, rec.to, rec.body, files.map(f => f.path), cc, account));
		if (r.code === 0) return done(`${rec.to}에게 답장을 보냈어요`);
		return told(r, "보내지 못했어요. 그 사이 새 메일이 왔다면 이 초안은 낡은 거예요. 다시 초안을 만들어야 해요: ", zeleVerdict);
	}
	const site = webmailSite(rec.source);
	if (!site) {
		// With no plugin that sends replies the answer is the same whoever's mailbox it is: no `zele whoami` (a CLI that can take seconds) to find out.
		if (rec.compose || !pluginsReply()) return fail(MANUAL, "manual_only");
		// A plugin that did not ask for an account (needsAccount) may not send through zele at all: it gets what is on record and refuses the rest itself.
		const mailbox = account ?? zeleAccountOf(rec) ?? addressedLogin(rec, await zeleLogins(run));
		const vanished = vanishedFile(files);
		if (vanished) return vanished;
		const sent = await pluginReply({ source: rec.source, id: rec.mailId, ...(mailbox ? { account: mailbox } : {}), to: rec.to, ...(cc.length ? { cc: cc.join(", ") } : {}), ...(rec.mode === "all" ? { all: true } : {}), ...(rec.subject ? { subject: rec.subject } : {}), body: rec.body, attachments: files.map(f => ({ name: f.name, path: f.path, size: f.size })) });
		if (!sent) return fail(MANUAL, "manual_only");
		// A plugin is a third party: only an explicit "sent": "no" says nothing left (design 2.3); any other failure may have gone out.
		if (sent.ok) return { ...sent, sent: "yes" };
		// A plugin often words its failure around its tool's stderr ("보내지 못했어요: (node:8498) ExperimentalWarning: ..."): the owner reads it without the warnings.
		const message = withoutRuntimeWarnings(sent.message).trim();
		if (message !== sent.message.trim()) log(`reply draft: plugin send failed: ${sent.message}`);
		if (sent.sent === "no") return { ...sent, message, sent: "no", code: "rejected", vars: { said: maskSecrets(message).text.slice(0, 300) } };
		if (sent.sent === "maybe") return { ...sent, message, sent: "maybe", code: "unknown" };
		const said = spoken(message);
		if (LOGIN_LOST.test(said)) return { ...sent, message, sent: "no", code: "login_expired" };
		if (NO_CONNECT.test(said)) return { ...sent, message, sent: "no", code: "offline" };
		if (ACCOUNT_AMBIGUOUS.test(said)) return { ...sent, message, sent: "no", code: "account_needed" };
		if (BEFORE_SEND.test(said)) return { ...sent, message, sent: "no", code: "tool_before_send" };
		if (PLUGIN_REJECTED.test(said)) return { ...sent, message, sent: "no", code: "rejected", vars: { said: maskSecrets(message).text.slice(0, 300) } };
		return { ...sent, message, sent: "maybe", code: "unknown" };
	}
	const saved = await run(["bun", WEBMAIL_MAIL, site, "draft", "--", rec.to, rec.subject ?? "", rec.body]);
	const id = /초안 저장:\s*(\S+)/.exec(saved.stdout)?.[1];
	if (saved.code !== 0 || !id) return told(saved, "웹메일 초안을 만들지 못했어요: ", toolBeforeSend);
	const approved = await run(["bun", WEBMAIL_MAIL, site, "approve", id]);
	if (approved.code !== 0) {
		await discardWebmail(run, site, id);
		return told(approved, "웹메일 전송 승인을 기록하지 못했어요: ", toolBeforeSend);
	}
	const sent = await run(["bun", WEBMAIL_MAIL, site, "send", id]);
	if (sent.code === 0) return done(`${rec.to}에게 답장을 보냈어요`);
	const outcome = told(sent, "보내지 못했어요: ", () => webmailVerdict(sent));
	if (outcome.sent === "no") await discardWebmail(run, site, id);
	return outcome;
}
