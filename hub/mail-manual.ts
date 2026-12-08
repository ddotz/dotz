// The drafts the owner writes himself in the mail app (web/js/30-mail-box.js: the 메일 쓰기 sheet and the reply box under an open mail):
// POST /api/mail/compose with a body and no ref makes the draft, stages his files and the gateway posts the send-approval card (hub/routes.ts).
// Nothing is sent from here: the owner's 보내기 on that card runs features/reply-drafts/bin/draft.ts send (hub/approval-send.ts), which goes
// through the same gate, claim and mailer as every other draft (features/reply-drafts/lib/flow.ts sendDraft).
import { statSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import { appEntries, instanceIdOf, readAppsFile } from "./integrations.ts";
import { mailByKey, type MailRecord } from "./mail.ts";
import { ownAddressesFor } from "./mail-state.ts";
import { instanceOf } from "./reply-model.ts";
import { dataDir, validApp, webmailSite } from "./reply-mail.ts";
import { linkedComment } from "./comments/linked.ts";
import { claimHolder } from "./draft-claim.ts";
import { pluginRepliesWithFiles } from "./plugins.ts";
import { reasonOf } from "./reply-reasons.ts";
import { addStagedBytes, removeStagedFile, stagedFiles, type StagedFile } from "../features/reply-drafts/lib/staged.ts";
import { addDraft, claimFile, draftViews, getDraft, newId, patchDraft, type DraftRec } from "../features/reply-drafts/lib/store.ts";
import { addressesOf, gmailKey, selfKeys, untag } from "./reply-draft.ts";
import { DATA_DIR } from "./config.ts";

const WEBMAIL = /^webmail[:/-]([a-z0-9-]+)$/;
const RECIPIENTS_MAX = 20;

export type ManualReplyHook = {
	held?: (id: string) => string | undefined;
	revising?: (id: string) => boolean;
	forget?: (id: string) => unknown;
	notify?: (ref: string) => void;
};
let replyHook: ManualReplyHook | undefined;
export const setManualReplyHook = (h: ManualReplyHook | undefined): void => void (replyHook = h);

// The mail source that sends for an instance: zele (the default, or an instance filtered to it) or a webmail-no-api site.
export function sourceOf(app: string): { source: string } | { error: string } {
	if (!validApp(app) || !instanceIdOf("mail", app)) return { error: `메일 앱 이름이 아니에요: ${app}` };
	const raw = readAppsFile(dataDir())[app];
	if (app !== "mail" && (!raw || raw.deleted || !appEntries(dataDir()).some(e => e.key === app))) return { error: `그런 메일 앱이 없어요: ${app}` };
	if (raw?.off) return { error: `${app} 앱이 꺼져 있어요` };
	const src = (raw?.filter?.source ?? "").trim().toLowerCase();
	if (!src || src === "zele") return { source: "zele" };
	const site = WEBMAIL.exec(src)?.[1] ?? webmailSite(src);
	// Any other source is a category of the one mailbox (mail-orders = `orders`, posted by a mail watch from zele threads): a new mail goes out through zele.
	return { source: site ? `webmail:${site}` : "zele" };
}

export type ManualIn = {
	/** The text he typed. Empty is refused: a draft with no body is not worth a card. */
	body?: string;
	to?: string;
	cc?: string;
	subject?: string;
	/** The mail he answers (a mail key); without it this is a new mail. */
	replyTo?: string;
	/** The mail app instance; without it the instance that owns the answered mail, else the default one. */
	app?: string;
	/** His uploads, already validated as this gateway's (hub/files.ts ownerFiles). */
	files?: { path: string; name?: string }[];
	/** Optional callback notified after creating or updating a draft (defaults to reply SSE emit). */
	onReply?: (ref: string) => void;
};
export type Manual = { ok: true; rec: DraftRec; app: string; attachments: StagedFile[] } | { ok: false; error: string; code: number };

const BODY_MAX = 20_000;
const RCPT_MAX = 500;
const text = (v: unknown, max: number): string => (typeof v === "string" ? v.trim().slice(0, max) : "");
const canManualAttach = (source: string): boolean => source === "zele" || (!webmailSite(source) && pluginRepliesWithFiles(source));

function splitAddresses(raw: string): string[] {
	const out: string[] = [];
	let cur = "", quoted = false;
	for (let i = 0; i < raw.length; i++) {
		const ch = raw[i]!;
		if (ch === '"') quoted = !quoted;
		if (ch === "," && !quoted) {
			if (cur.trim()) out.push(cur.trim());
			cur = "";
		} else cur += ch;
	}
	if (cur.trim()) out.push(cur.trim());
	return out;
}

function uniqValid(entries: readonly string[], own: ReadonlySet<string>): { ok: true; list: string[] } | { ok: false; error: string; code: number } {
	const list: string[] = [], seen = new Set<string>();
	for (const entry of entries) {
		const found = addressesOf(entry);
		if (!found.length) return { ok: false, error: `'${entry || "(빈 값)"}'은(는) 메일 주소가 아니에요`, code: 400 };
		for (const a of found) {
			if (own.has(untag(a))) return { ok: false, error: `${a}은(는) 내 주소라서 받는 사람이 될 수 없어요`, code: 400 };
			const k = gmailKey(a);
			if (!seen.has(k)) (seen.add(k), list.push(a));
		}
	}
	if (list.length > RECIPIENTS_MAX) return { ok: false, error: `받는 사람·참조는 ${RECIPIENTS_MAX}명까지예요`, code: 400 };
	return { ok: true, list };
}

function validateRecipientStrings(toRaw: string, ccRaw: string, self: readonly string[]): { ok: true; cc: string[] } | { ok: false; error: string; code: number } {
	const own = selfKeys(self);
	const toParsed = uniqValid(splitAddresses(toRaw), own);
	if (!toParsed.ok) return toParsed;
	if (!toParsed.list.length) return { ok: false, error: "받는 사람을 적어 주세요", code: 400 };
	if (!ccRaw) return { ok: true, cc: [] };
	const ccParsed = uniqValid(splitAddresses(ccRaw), own);
	if (!ccParsed.ok) return ccParsed;
	if (toParsed.list.length + ccParsed.list.length > RECIPIENTS_MAX) return { ok: false, error: `받는 사람·참조는 ${RECIPIENTS_MAX}명까지예요`, code: 400 };
	return { ok: true, cc: ccParsed.list };
}

function selfOfMail(source: string, app: string, account?: string): string[] {
	const apps = readAppsFile(dataDir());
	const own = apps[app]?.filter?.account?.trim();
	const named = !own && source !== "zele" ? new Set(Object.values(apps).flatMap(a => (!a.deleted && a.filter?.source?.trim().toLowerCase() === source.toLowerCase() && a.filter.account?.trim() ? [a.filter.account.trim()] : []))) : undefined;
	const acct = account ?? (own || (named?.size === 1 ? [...named][0] : undefined));
	return [...new Set([...ownAddressesFor(source), ...(acct ? [acct] : [])])];
}

const emitReplyChanged = (ref: string, onReply?: (ref: string) => void): void => {
	if (onReply) onReply(ref);
	else replyHook?.notify?.(ref);
};

function editBlockReason(id: string): string | undefined {
	const linked = linkedComment(id);
	const code = replyHook?.held?.(id) ?? (linked ? replyHook?.held?.(linked) : undefined);
	if (code) return reasonOf(code as Parameters<typeof reasonOf>[0]).text;
	const revising = replyHook?.revising?.(id) || (linked !== undefined && replyHook?.revising?.(linked)) || claimHolder(`${claimFile(id)}.revise`) === "live";
	return revising ? reasonOf("revising").text : undefined;
}

/** The mail app instance a draft from the app belongs to: the one that owns the answered mail, else the default. */
export const manualApp = (mail?: MailRecord): string => {
	const key = instanceOf(appEntries(DATA_DIR), "mail", mail ? `mail:${mail.key}` : undefined);
	return key || "mail";
};

/** The mail a reply box answers: the record, so its sender, subject and account ride on the draft. */
const answered = (key: string): MailRecord | undefined => (key ? mailByKey(key) : undefined);

export function manualDraft(i: ManualIn): Manual {
	const body = text(i.body, Infinity);
	const to = text(i.to, Infinity);
	const cc = text(i.cc, Infinity);
	if (!body) return { ok: false, error: "내용을 적어 주세요", code: 400 };
	if (!to) return { ok: false, error: "받는 사람을 적어 주세요", code: 400 };
	if (body.length > BODY_MAX) return { ok: false, error: "내용이 너무 길어요. 20,000자까지 쓸 수 있어요", code: 400 };
	if (to.length > RCPT_MAX) return { ok: false, error: "받는 사람이 너무 많아요. 500자까지 적을 수 있어요", code: 400 };
	if (cc.length > RCPT_MAX) return { ok: false, error: "참조가 너무 길어요. 500자까지 적을 수 있어요", code: 400 };
	const replyTo = text(i.replyTo, 200);
	const mail = answered(replyTo);
	if (replyTo && !mail) return { ok: false, error: "이 메일을 찾지 못했어요", code: 404 };
	const app = text(i.app, 60) || manualApp(mail);
	const via = sourceOf(app);
	if ("error" in via) return { ok: false, error: via.error, code: 400 };
	const source = mail?.source ?? via.source;
	const files = i.files ?? [];
	if (files.length && !canManualAttach(source)) return { ok: false, error: "이 메일은 파일을 붙여 보낼 수 없어요", code: 409 };
	const self = selfOfMail(source, app, mail?.account);
	const validRcpts = validateRecipientStrings(to, cc, self);
	if (!validRcpts.ok) return validRcpts;
	for (const f of files) {
		try {
			if (!statSync(f.path).isFile()) return { ok: false, error: `${f.name ?? f.path}을(를) 붙이지 못했어요`, code: 400 };
		} catch {
			return { ok: false, error: `${f.name ?? f.path}을(를) 찾지 못했어요`, code: 400 };
		}
	}
	const id = newId();
	// The files are staged under the draft's own id, so the approval card, the draft sheet and the send all see the same list; each keeps
	// the name he picked (an upload is stored with a timestamp in front of it). A file that cannot be copied takes the copied ones away again,
	// so nothing is left behind for a draft that was never made.
	const staged: StagedFile[] = [];
	try {
		for (const f of files) staged.push(addStagedBytes(id, f.name || basename(f.path), readFileSync(f.path)));
	} catch (error) {
		for (let n = 0; n < staged.length; n++) removeStagedFile(id, 0);
		return { ok: false, error: `첨부파일을 붙이지 못했어요: ${(error as Error).message}`, code: 400 };
	}
	const customSubject = text(i.subject, 300);
	const defaultSubject = mail ? `Re: ${mail.subject}` : "";
	const subject = customSubject || defaultSubject;
	const subjectEdited = Boolean(customSubject && (!mail || customSubject !== defaultSubject));
	const mailTo = mail?.to ? addressesOf(mail.to) : [];
	const mailCc = mail?.cc ? addressesOf(mail.cc) : [];
	const mailPeople = mail ? new Set([...addressesOf(mail.from), ...mailTo, ...mailCc, ...addressesOf(mail.replyTo)].map(gmailKey)) : undefined;
	const ownerRecipients = Boolean(!mail || (mail && (/^(?:fw|fwd)\s*:/i.test(subject) || addressesOf(to).some(a => !mailPeople!.has(gmailKey(a))))));
	const ownerCc = Boolean(mail && !ownerRecipients && validRcpts.cc.some(a => !mailPeople!.has(gmailKey(a))));
	const rec: DraftRec = {
		id,
		kind: "mail",
		app,
		// A reply answers through the mail's own source (a plugin's mail goes back through that plugin), a new mail through the app's.
		source,
		mailId: mail ? mail.id : `compose-${id}`,
		ref: mail ? mail.key : `compose-${id.toLowerCase()}`,
		...(mail ? {} : { compose: true }),
		manual: true as const,
		...(mail?.account ? { account: mail.account } : {}),
		...(ownerRecipients ? { ownerRecipients: true as const } : {}),
		...(ownerCc ? { ownerCc: true as const } : {}),
		...(subjectEdited ? { subjectEdited: true as const } : {}),
		to,
		...(validRcpts.cc.length ? { cc: validRcpts.cc } : {}),
		...(subject ? { subject } : {}),
		body,
		status: "pending",
		created: new Date().toISOString(),
		changes: [],
		questions: [],
		item: {
			kind: "mail",
			app,
			from: mail?.from ?? "",
			...(mailTo.length ? { to: mailTo } : {}),
			...(mailCc.length ? { cc: mailCc } : {}),
			...(mail?.replyTo ? { replyTo: mail.replyTo } : {}),
			...(self.length ? { self } : {}),
			text: "",
		},
	};
	addDraft(rec);
	emitReplyChanged(rec.id, i.onReply);
	return { ok: true, rec, app, attachments: stagedFiles(rec.id) };
}

/** The reply draft of received mail `key` a session writes (hub/mail-cli.ts reply): the pending reply draft of that mail takes the new text as its next version, so asking
 * again is the same draft and never a second; else a new one as the owner's reply box makes it (to the sender, `Re:` subject, the mail's own source). */
export function replyDraft(key: string, d: { body: string; to?: string; cc?: string; subject?: string; onReply?: (ref: string) => void }): Manual {
	const mail = answered(key);
	if (!mail) return { ok: false, error: "이 메일을 찾지 못했어요", code: 404 };
	const pending = draftViews().find(x => x.ref === key && x.status === "pending" && !x.compose);
	if (!pending) return manualDraft({ replyTo: key, body: d.body, to: d.to || mail.replyTo || mail.from, ...(d.cc ? { cc: d.cc } : {}), ...(d.subject ? { subject: d.subject } : {}), ...(d.onReply ? { onReply: d.onReply } : {}) });
	const block = editBlockReason(pending.id);
	if (block) return { ok: false, error: block, code: 409 };
	const body = text(d.body, Infinity);
	if (!body) return { ok: false, error: "내용을 적어 주세요", code: 400 };
	if (body.length > BODY_MAX) return { ok: false, error: "내용이 너무 길어요. 20,000자까지 쓸 수 있어요", code: 400 };
	const nextTo = d.to !== undefined ? text(d.to, Infinity) : pending.to;
	const nextCcRaw = d.cc !== undefined ? text(d.cc, Infinity) : "";
	if (nextTo.length > RCPT_MAX) return { ok: false, error: "받는 사람이 너무 많아요. 500자까지 적을 수 있어요", code: 400 };
	if (nextCcRaw.length > RCPT_MAX) return { ok: false, error: "참조가 너무 길어요. 500자까지 적을 수 있어요", code: 400 };
	const self = [...new Set([...selfOfMail(pending.source, pending.app, mail.account), ...(pending.item.self ?? [])])];
	const validRcpts = validateRecipientStrings(nextTo, nextCcRaw, self);
	if (!validRcpts.ok) return validRcpts;
	const mailTo = mail.to ? addressesOf(mail.to) : [];
	const mailCc = mail.cc ? addressesOf(mail.cc) : [];
	const mailPeople = new Set([...addressesOf(mail.from), ...mailTo, ...mailCc, ...addressesOf(mail.replyTo)].map(gmailKey));
	const subject = d.subject !== undefined ? text(d.subject, 300) : pending.subject;
	const subjectEdited = d.subject !== undefined && subject !== `Re: ${mail.subject}`;
	const explicitForward = d.to !== undefined && addressesOf(nextTo).some(a => !mailPeople.has(gmailKey(a)));
	const explicitCc = d.cc !== undefined && validRcpts.cc.some(a => !mailPeople.has(gmailKey(a)));
	replyHook?.forget?.(pending.id);
	patchDraft(pending.id, {
		body,
		manual: true as const,
		...(d.to !== undefined ? { to: nextTo } : {}),
		...(d.cc !== undefined ? { cc: validRcpts.cc } : {}),
		...(d.subject !== undefined ? { subject, ...(subjectEdited ? { subjectEdited: true as const } : {}) } : {}),
		...(explicitForward ? { ownerRecipients: true as const } : {}),
		...(explicitCc ? { ownerCc: true as const } : {}),
		item: {
			...pending.item,
			...(mailTo.length ? { to: mailTo } : {}),
			...(mailCc.length ? { cc: mailCc } : {}),
			...(self.length ? { self } : {}),
		},
	});
	const rec = getDraft(pending.id)!;
	emitReplyChanged(rec.id, d.onReply);
	return { ok: true, rec, app: rec.app, attachments: stagedFiles(rec.id) };
}
